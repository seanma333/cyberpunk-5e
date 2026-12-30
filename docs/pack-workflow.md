# Compendium pack workflow

Foundry v12 stores compendium packs as LevelDB directories: binary, per-machine,
and impossible to review in a diff. This module therefore keeps a readable JSON
copy of every pack under `src/packs/` and treats the LevelDB as build output.

```
src/packs/<pack>/*.json        tracked source of truth
        │   ▲
  pack  │   │  unpack
        ▼   │
packs/<pack>/                  compiled LevelDB — gitignored
        │
        ▼
module.json  →  Foundry loads the compendium
```

`packs/` is entirely untracked. A fresh clone has no compendium data until you
build it.

## Setup

```bash
npm install
npm run pack     # build every pack from src/packs/
```

The repo is symlinked into Foundry's module directory, so a build is visible in
Foundry after a reload.

## The two directions

**`npm run pack`** compiles `src/packs/<pack>/` into `packs/<pack>/`. Use it
after editing JSON by hand, and after a fresh clone.

Foundry holds the pack databases open while it runs, and writing to them
underneath it corrupts the LevelDB — so `pack` refuses to run while Foundry is
open. Quit Foundry first. (`FORCE_PACK=1` overrides this; only use it if you are
certain the packs are not loaded.)

**`npm run unpack`** extracts `packs/<pack>/` back into `src/packs/<pack>/`.
This is the direction that matters most day to day: most packs in this module
were authored by hand in Foundry, so Foundry is where edits happen and `unpack`
is how they get captured into git.

`unpack` reads the compendium but opens the database read-write, so LevelDB may
compact it — the files change even though the documents do not. It works with
Foundry open and has not caused problems, but reload the world afterwards, and
quit Foundry first if you want the pack files left strictly alone.

### What a round trip costs

`unpack` writes back **everything Foundry touched**, not just the documents you
edited, and Foundry touches a lot on load. One round trip in December 2026
produced 141 modified files for four intended edits:

- **79 monsters**, with `_key` moved from the first key to the last. Pure noise.
- **33 weapon mods**, where each effect gained `sort`, `tint`, a full `duration`
  object and an empty `_stats`. Schema defaults, written out explicitly.
- **6 firearms**, whose `properties` turned from a 3.x object of booleans into a
  4.x array of the true ones. Semantically identical.
- **18 items** with real changes, of which **one** was content the source did not
  already have.

So read the diff semantically, not as a file count — compare parsed values and
ignore key order — and `git checkout --` the files whose values did not change.

### `damage.parts` on a consumable, and the part that disappears

`ConsumableData.#migrateDamage()` — and `WeaponData.#migrateDamage()` with it —
moves the first damage part into `system.damage.base` **and removes it from the
array**:

```js
if ( "base" in (source.damage ?? {}) ) return;
if ( source.damage?.parts?.[0] ) {
  source.damage.base = BaseActivityData.transformDamagePartData(systemData, source.damage.parts.shift());
}
```

For a weapon that is exactly right: an attack activity sets `includeBase` and
rolls it. For a **consumable** it is a trap, because `offersBaseDamage` is only
true for ammunition and only *attack* activities read base damage at all. A
grenade's save activity, or a serum's heal activity, never sees it. So:

- two parts (frag grenade, pipe bomb) → the activity rolls the **second** only;
- one part (napalm, plastic explosive) → the activity rolls **nothing**;
- a heal activity → `transformTypeData` reads `parts[0]`, which is gone, and
  every healing field comes out **blank**.

This cost a full test cycle in December 2026, and it was not only the new items:
29 damaging consumables were affected, the core Potion of Healing, Alchemist's
Fire and Flask of Holy Water among them.

**The fix is the early return.** Author `system.damage.base` explicitly — empty
is fine and says what is true, that the activity owns the damage — and the shift
never happens, so every part survives into the activity. Any new damaging
consumable needs that key.

### The partial-activity trap

A compendium item that is still 3.x-shaped gets its activity built at load by
dnd5e's migration, **not** from the stored source. Edit that activity's dice in
Foundry and the write-back stores only the fields you changed:

```json
"activities": { "dnd5eactivity000": { "damage": { "parts": [ … ] } } }
```

No `_id`, no `type` — because the rest was never in the source to begin with.
That is poison on the next load: `#shouldCreateInitialActivity()` bails as soon
as `system.activities` is non-empty, so the migration that would have built the
whole activity no longer runs, and `_stats.systemVersion` has been bumped to
4.4.4, which disables it a second time over.

**So do not edit a 3.x item's activity in Foundry and unpack it.** Change the
item's `system.damage.parts` in `src/` and `npm run pack` instead, or convert the
item to an explicit 4.x activity in one deliberate edit.

### A compendium index never runs a migration

dnd5e migrates the 3.x item shape to 4.x in `_migrateData`, which runs when a
**document is instantiated**. A compendium *index* is built straight from stored
source, so it never runs. Anything dnd5e reads out of an index therefore sees
exactly what `src/packs/` holds, un-migrated.

`Trait.categories()` reads the index, and guards only against a missing entry:

```js
for ( const [key, index] of baseItems ) {
  if ( !index ) continue;
  let type = index.system.type.value;   // throws when system.type is absent
```

So a registered base item whose source still carries the 3.x `toolType` — rather
than `type.value` — throws there, and because `TraitAdvancement#actorSelected`
walks *every* trait type when the mode is `default`, one bad tool id takes down
**every Trait advancement in the world**, Skills included. Variant Human stops
rendering. In December 2026 all 12 tools in `cyberpunk-tools` were in this state.

**Any item registered in a `CONFIG.DND5E` id map needs `system.type.value` in its
stored source.** The 3.x keys that must be converted are `toolType`,
`weaponType`, `armor.type` and `consumableType`; `baseItem` moves to
`type.baseItem`. `ItemTypeTemplate.#migrateType` shows the exact mapping.

Only items reachable through such a map can break this way, which is why the rest
of the packs were unaffected: `scripts/cyberpunk_tools.js` is the only place this
module registers base items, and it registers tools alone. The other packs are
still 3.x-shaped in this respect, which is harmless as long as nothing registers
them — but it is the first thing to check if a Trait advancement ever breaks
again.

Either command takes optional pack names:

```bash
npm run pack   -- cyberpunk-armor cyberpunk-gear
npm run unpack -- cyberpunk-monsters
```

## Typical loop

1. Edit a compendium item in Foundry and test it in a world.
2. `npm run unpack` — the change appears as a reviewable JSON diff.
3. Read that diff semantically and revert the files whose values did not change
   (see *What a round trip costs* above).
4. Commit.

For anything the 4.x migration generates — activities, above all — the loop runs
the other way instead: edit `src/`, `npm run pack`, quit and relaunch Foundry,
and drag a **fresh** copy from the compendium. An item already on an actor never
updates from the compendium, so testing an owned copy will show you the old
numbers no matter how many times you repack.

## The generators live in `tmp/`, which git ignores

`cyberware-from-wiki.py`, `conditions-from-wiki.py` and `foundryify-svg.py` sit
in `tmp/` and are **not tracked**. They read the wiki from an absolute path on
one machine, so they were never portable, and keeping them out of the repository
says so plainly.

What this costs is worth knowing. The packs they produce *are* tracked, under
`src/packs/`, so nothing a release ships depends on these files existing. What
is not backed up is the ability to **re**generate: if `tmp/` is cleared, the
52-item cyberware pack can still be edited by hand or unpacked from Foundry, but
rebuilding it from the wiki would mean writing the generator again. Worth a copy
somewhere durable if the wiki is still moving.

They resolve the repository as `__file__`'s grandparent, so `tmp/` and the old
`tools/` are interchangeable — moving one back needs no edit.

`tools/journals-from-wiki.mjs` is the exception and the pattern to follow: it is
tracked, it takes the wiki's location as an argument instead of hard-coding one
machine's path, and it can read the published repo over HTTPS when there is no
local checkout at all. Any generator worth keeping should move to that shape.

## Cyberware is generated from the wiki

`cyberpunk-cyberware` is not hand-authored in Foundry like the other packs. The
wiki holds 27 families across 52 tier items, with the per-tier rules text and
two independent cost tables, so `tmp/cyberware-from-wiki.py` reads
`content/System Updates/Cyberware/*.md` and writes the item JSON directly:

```bash
python3 tmp/cyberware-from-wiki.py 1     # batch: 1, 2, 3 or all
npm run pack -- cyberpunk-cyberware
```

Item ids are derived from the family name and tier, so re-running overwrites in
place instead of creating new documents — safe to run again whenever the wiki
changes. The nine items that predate the generator keep their original ids
through an explicit table in the script; do not renumber them.

What the generator decides, and what it leaves alone:

- A mechanic that is an **always-on number** becomes an Active Effect.
- An ability with a **pool of uses** becomes a Utility activity carrying that
  pool, so the sheet shows a button with the uses on it. Only a pool dnd5e can
  recover is modelled — a rest period (`sr`, `lr`), a daily recharge (`dawn`),
  or a fixed count the player resets by hand. An item with one pool keeps it in
  `system.uses`, which is what the inventory row reads; an item with two
  independent pools (Encephalon tier 3, say) gives each activity its own
  `uses` and consumes `activityUses`, because one counter cannot serve both.
- An ability with an **area** gets an activity even when it has no pool, so the
  sheet can place the measured template: Dermal Barrier's 90-foot cone is the
  reason the activity exists at all.
- A family the wiki describes as a **weapon in its own right** — Cyberclaws, and
  the limbs that become natural weapons — is a `weapon` item rather than a
  trinket, so the attack activity rolls the item's own damage, proficiency
  applies, and a bonus to attack and damage is `system.magicalBonus` instead of
  a hand-written formula. A magical bonus needs the `mgc` property too: dnd5e
  only applies it when the item is attuned.
- Extra damage on a hit you have already rolled (Cyberarms' piston, Cyberclaws'
  poison) is a **damage** activity, not an attack, and a pool that recharges by
  dice uses recovery type `formula`.
- A **bank of charges** that several abilities spend at different rates (batch 3)
  goes in `system.uses`, listed in `CHARGES`, and each activity names its own
  cost as an `itemUses` consumption target. Where the wiki lets one activation
  spend a variable amount, `consumption.scaling.max` is the **total** allowed,
  not the extra — dnd5e shows the player a 1-to-max slider and stores
  `value - 1` — and a damage part set to `scaling.mode = "whole"` with
  `number: 1` then grows one die per charge, so the cost and the dice stay in
  step. An ability that spends charges *and* is capped per rest (Internal
  Battery's defibrillator) carries two consumption targets, the second against
  its own `uses`.
- The pack is **foldered by tier**: four `!folders!` documents named Tier 1 to
  Tier 4, written on every run whichever batch was asked for, and each item is
  filed by its own tier. A folder is an ordinary document in the pack, so one
  that no document defines is silently ignored — which is what used to happen
  here, with all 52 items claiming a folder id that existed nowhere and landing
  at the root.
- An ability that **reproduces a real spell** is a `cast` activity pointing at
  `Compendium.dnd5e.spells.Item.<id>` (pinned in `SPELLS`; the system's own pack,
  so no module is needed — the wiki was reworded to stay inside the SRD). Using
  the cached spell finds the activity again through its `cachedFor` flag, applies
  *that* activity's consumption, and skips spell slot consumption because a
  linked activity exists, so charges come off the bank and the wearer's own
  spellcasting is untouched. The activity's own `name` wins over the spell's
  (`this._source.name || spell.name`), which is what lets the Hologram
  Projector's buttons stay "Mimic X" while running the real spell — the wiki
  insists holograms are not magic, and the sheet does not enforce that. Default
  `properties` strip the verbal, somatic and material components, `spellbook` is
  false, and `CastActivityData` deletes `effects` from the schema, so no
  `effects` key is emitted.
- A **flat save DC** leaves `save.dc.calculation` empty and puts the number in
  `save.dc.formula`: dnd5e reads the formula only when no calculation is named,
  so the DC stays put instead of tracking the wearer's spellcasting.
- A **cooldown measured in turns** (Laser Designator) has no matching recovery
  period, and anything else conditional stays in the description.
- Effect values on a **formula field** are written signed (`"+2"`, not `"2"`),
  because ADD mode concatenates strings rather than summing them: two attuned
  implants both adding to Strength saves would otherwise read `"12"`. dnd5e's
  `ActiveEffect5e.FORMULA_FIELDS` covers `system.attributes.ac.bonus`, which is
  not in the schema proper.
- A speed that **equals another speed** (Hydraulic Jacks' tier 3 climb) is
  written as `@attributes.movement.walk`, which works only because DAE is
  installed — hence `relationships.requires` in `module.json`. Core dnd5e
  substitutes roll data for just the eleven keys in
  `ActiveEffect5e.FORMULA_FIELDS` and movement is not among them, so without DAE
  the value casts to NaN; and because `movement.climb` starts as `null` and
  dnd5e turns an UPGRADE on a null into an OVERRIDE, that NaN gets *written*
  rather than ignored. The change rides at priority 40, above the walk bonuses
  at 20, so DAE copies the speed after those have landed.
- A mechanic the player **spends** rather than simply has gets the same effect,
  shipped `disabled: true` for them to toggle — `suspended("Jets Firing", ...)`
  in the generator, which splits into its own effect document so switching it
  does not disturb the item's passive changes. Jet Boosters' flying speed is the
  case: it runs off 4 hours of capability recharging 2 hours per 12 idle, which
  no recovery period expresses, so an always-on speed would read as unlimited
  flight. Surfacing the number and leaving the duration to the table is the
  point; a change the player cannot see is worse than one they must remember.

Higher tiers are the one place the generator rewrites rather than copies. The
wiki writes them as deltas ("Previous tier applies, except ..."), which a
compendium item read on its own cannot use, so the `COMPOSED` table restates
each such tier in full and the build refuses any deferring tier that is missing
from it. Within an entry, a paragraph that is a *verbatim* copy of another
tier's is written as `carry(tier, "opening words")` instead of being retyped:
it is resolved from the page at build time, so a reword on the wiki flows
through. If the opening words stop matching exactly one paragraph the build
fails, which is deliberate — somebody has to re-read the tier.

Because the wiki is the ruleset authority, a description that looks wrong is
fixed on the wiki and regenerated, not edited in Foundry and unpacked.

## The rules journals are generated from the wiki too

`cyberpunk-rules` holds three kinds of entry, built three different ways:

| Entry | Built by | Tracked |
|---|---|---|
| Conditions | `tmp/conditions-from-wiki.py` | no |
| Vehicles | a one-off script, since deleted | no |
| System Updates, Reference Tables, Currency, Armor, Firearms, Hacking, Drugs | `tools/journals-from-wiki.mjs` | **yes** |

The **Drugs** entry carries a page per street drug (Bliss, Amp, Grind, Jazz,
Sharp, Muse). A drug is a rules effect rather than a thing on a sheet, so no
pack holds drug items — those pages are what the Street Drugs table in
*Reference Tables* links to, and the only rows in it that point at prose instead
of at a compendium item.

### `tools/journals-from-wiki.mjs`

The newest generator is the first one that is tracked, and the first that runs
on a machine with no local wiki. Both of those are deliberate — see *The
generators live in `tmp/`* above for what the untracked ones cost.

```bash
npm run journals                      # ../cyberpunk-dnd5e-wiki, or $CP5E_WIKI
npm run journals -- --wiki ../elsewhere
npm run journals -- --from-github     # read the public repo instead
npm run journals:check                # report drift, write nothing, exit 1 if any
npm run pack -- cyberpunk-rules
```

The wiki is a **source-time** dependency, never a build-time one. The generated
JSON is committed and `npm run pack` and the release workflow read only that, so
a clone without the wiki builds and ships the module exactly as before — it just
cannot regenerate these entries. That is why there is no `prepack` hook wiring
this into the build, and there should not be one.

`--from-github` reads `raw.githubusercontent.com` on branch `v5`. The wiki repo
is public and its `private/` folder is gitignored, so nothing unpublished can
reach a journal that way. It reads the branch rather than your working copy,
which matters while you are mid-edit, which is why a local path stays the
default.

What it decides:

- **Rules prose and the reference tables, not the catalog descriptions.** The
  paragraph explaining what a Hazmat Suit does, each weapon mod's effect, the
  per-vehicle write-ups, Feats, Cyberware and Backgrounds are deliberately
  absent, because each already ships as a compendium item carrying that same
  text. Adding one is a decision to maintain that duplication, not an oversight
  to correct.
- **The tables are the exception.** A table is for comparing rows, which is the
  one thing a compendium list of items cannot do, so the ten `Reference Tables`
  pages collect every price and stat table in the ruleset. They duplicate no
  prose — only numbers, re-read from the wiki on every run — and every row links
  back to the item it describes, so the compendium stays the single place a
  description lives.
- **Entry ids are literals** in `MANIFEST` so they can be grepped for; **page
  ids are hashed** from the entry id and the page name, so they are stable
  across runs but a renamed page gets a new id. Nothing outside the pack
  references them today, unlike the condition pages.
- **A wikilink resolves only if its target is in this compendium.** Links among
  the generated pages, and into the Conditions and Vehicles entries, become real
  `@UUID` enrichers; everything else — compendium items, House Rules, the
  district and city pages in Setting and Lore — flattens to bold text, because a
  broken enricher renders as a red "unknown document" chip and reads worse than
  plain text.
- **Heading anchors cannot survive.** A Foundry UUID resolves to a page, not to
  a heading inside one, so `[[Vehicles#Damage to Riders]]` lands at the top of
  the Vehicles page. Same-page anchors are resolved against the entry being
  built, then against every page by name, which is how the Street Drugs table in
  Reference Tables reaches the Drugs entry's per-drug pages. What an anchor
  never does is fall back to the *entry*, which means whichever page sorts first
  — that is how those six rows once all resolved to the Armor Table, looking
  like working links until you clicked one. An anchor that names no page at all
  flattens to bold.
- **Table rows link to their compendium item.** A page in `REFERENCE_TABLES`
  names the packs its rows draw on, and the first column of every body row
  becomes an `@UUID` enricher — click to open the sheet, drag to add it to a
  character. Tiered items are one pack item per tier, so there the *cost* cell
  of each `Cost (Tier N)` column carries the link instead. Names are matched
  case-insensitively through `ITEM_ALIASES`, which holds spelling differences
  only (`Crossbow, light` → `Light Crossbow`) and never maps one thing to a
  different thing. A row that resolves to nothing and is not in the page's
  `allowUnlinked` list **fails the run**, so a renamed item cannot quietly
  demote a row back to plain text.
- **A pipe inside a table cell is escaped**, which is how the wiki writes a
  labelled wikilink in a table (`[[#Bayonet\|Bayonet]]`). Only unescaped pipes
  divide cells.
- **Emphasis is matched on a delimiter stack**, not with regexes. `Weapons.md`
  carries a malformed `***ranged weapons**,*`, which any open/close regex pair
  turns into overlapping tags and therefore invalid HTML; a stack closes the
  inner run first and produces well-formed markup from it. Every page is checked
  for balanced tags before it is written, because Foundry stores page text as
  raw HTML and does not repair it — a broken tag silently swallows the rest of
  the page, which is invisible in a diff and obvious only at the table.
- **The markdown subset is narrow on purpose.** Headings, tables, flat bullet
  lists, bold, italic, inline code and wikilinks, and nothing else. A construct
  outside that throws rather than guessing, so a new one on the wiki fails
  loudly here instead of rendering wrong in Foundry.
- A table cell holding only a dash becomes an em dash; the wiki writes blanks as
  `--`, which otherwise renders as a stray double hyphen.

### `tmp/conditions-from-wiki.py`

`tmp/conditions-from-wiki.py` builds the **Conditions** entry, with a page each
for Burning and Irradiated, from `content/System Updates/Conditions.md`:

```bash
python3 tmp/conditions-from-wiki.py
npm run pack -- cyberpunk-rules
```

It exists because dnd5e hangs a rule reference off every condition — a UUID
pointing at a journal page, which is what draws the dotted underline on a
character sheet and fills the hover tooltip. Burning is native to dnd5e, so it
arrived carrying dnd5e's reference, and that points into `content24`, the 2024
PHB appendix, on a world running legacy rules, describing a burning condition
this ruleset replaces outright. Irradiated had no reference at all.

Things to know:

- Page ids are a hash of the page name, so they are stable across runs but a
  **renamed page gets a new id**. The tool checks that
  `scripts/simple_conditions.js` still references the ids it just produced and
  fails if not, because a dead reference breaks quietly, in a tooltip.
- A new `##` heading on the wiki page also fails the run rather than shipping
  silently — its reference has to be wired up by hand.
- Burning and irradiated are the **only** conditions this module adds. Confused,
  Disarmed, Hexed, Slashed and Weakened were conditions until v1.2.3 and are
  markers now: a condition in `conditionTypes` advertises a rule, drawn as a
  dotted underline linking to a page, and those five have no rule to link to.
  So the rule here is simply that anything in `conditionTypes` has a page in
  this pack, and anything without one belongs in `MARKERS` instead.
- A page whose full text is too tall for a hover gets an entry in `TOOLTIPS`,
  which builds a condensed `system.tooltip` from the same parsed blocks — a
  named lead paragraph plus the table cut to chosen columns. Irradiated has one
  (713px of tooltip became 329px at dnd5e's 450px width); burning does not need
  one. The lead is matched by phrase and the columns by name, and a miss fails
  the run rather than quietly shipping a tooltip missing the thing it was for.
- Wiki links (`[[Gear|Fire Extinguisher]]`) render as their label only. There
  is no journal here for them to point at, and a dead link reads worse than
  plain text.

## Filenames and ids

`unpack` names files `<Document_Name>_<id>.json` and the JSON carries `_id` and
`_key` fields that tie a document to its pack entry. Preserve them: changing an
`_id` makes Foundry treat the document as a new one, breaking any actor sheet,
macro, or compendium link that referenced the old id.

## Overwrite protection

`unpack` replaces the contents of a pack's source directory. If the compiled
pack holds fewer documents than `src/packs/` already has, the tool refuses
rather than silently discarding the difference:

```
REFUSED cyberpunk-npc-templates: compiled pack has 64 documents but
src/packs has 75. Unpacking would discard 11.
```

That means the two have diverged and you need to decide which side is correct.
Naming the pack explicitly (`npm run unpack -- <pack>`) overrides the refusal
and takes the compiled pack's version.

## Most pack source is still dnd5e 2.1.4

Most of `src/packs` is 2.1.4-era source data, and works: the system's own
`_migrateData` runs on every load and moves the old fields into place before
anything reads them. Only documents that have been through Foundry and come back
via `unpack` carry the 4.4.4 shape, which is why the versions are mixed within a
single pack.

| Pack | items still at 2.1.4 |
|---|---|
| `cyberpunk-standard-weapons` | 36 of 39 |
| `cyberpunk-gear` | 23 of 31 |
| `cyberpunk-firearms` | 11 of 16 |
| `cyberpunk-tools` | 11 of 12 |
| `cyberpunk-armor` | **0** — migrated |

The cost only appears when our own code reads a pack *file* rather than a live
document. A raw 2.x item has no `system.type.value`, so a predicate written
against the 4.x path needs a second path for the old one forever — and a missing
field reads as "no match" rather than as an error, which is the worst way for it
to fail. `scripts/cyberpunk_mods.js` carries exactly those fallbacks for weapons
(`getWeaponCategory`, `getWeaponBaseItem`, `weaponHasProperty`), each with a
comment explaining why.

### `tools/migrate-pack-4x.mjs`

```bash
npm run unpack -- cyberpunk-armor          # Foundry closed, ALWAYS first
node tools/migrate-pack-4x.mjs --pack cyberpunk-armor --check
node tools/migrate-pack-4x.mjs --pack cyberpunk-armor
npm run pack -- cyberpunk-armor
```

It rewrites committed pack source only — nothing here touches an actor, an item
on a sheet or a scene, and no world migration is involved. The unpack comes first
because this rewrites `src` wholesale and Foundry is often ahead of it.

Every transform mirrors a named dnd5e 4.4.4 function and cites it at the call
site (`#migrateWeight` at `dnd5e.mjs:29221`, `#migrateAttunement` at 28853,
`#migrateType` at 30312, `_migrateStealth` at 30538), so the output is what the
system would have stored had the pack been authored at 4.4.4. Re-running is a
no-op, and `--check` exits 0 on a pack that is already migrated.

Two judgement calls are baked in:

- **`proficient` becomes `null`, not `0`.** The system's own migration turns the
  old `false` into `0`, and `EquipmentData#proficiencyMultiplier`
  (`dnd5e.mjs:30685`) early-returns on any finite value — which hard-codes the
  wearer as *not* proficient and never consults their armor training. Every
  weapon pack here leaves it null; armor now does too, so the character's
  proficiencies decide.
- **Stealth disadvantage is written as a property, not as the shim.**
  `_migrateStealth` sets `flags.dnd5e.migratedProperties`, which fixes a live
  document without rewriting the pack. Writing `stealthDisadvantage` into
  `system.properties` is what a natively-authored 4.x armor looks like, and it
  means the shim is no longer needed.

It only knows `equipment`. A weapon or tool pack needs its own type branch; it
throws on an unsupported type rather than guessing, and it refuses an item that
actually uses charges rather than silently dropping its recovery period.

## Pack inventory notes

Every declared pack has content. `cyberpunk-backgrounds` (33) and
`cyberpunk-feats` (7) were empty for a while — their documents were lost in the
LevelDB migration and recovered from an old branch.

Racial features used to live here as `cyberpunk-npc-racial-features`. They were
never cyberpunk-specific and were never declared in `module.json`, so they moved
to the `seanma-custom-5e-foundry` module, which pairs them with the NPC builder
that applies them.

`cyberpunk-npc-templates` is also gone. It duplicated `cyberpunk-monsters` — the
11 documents in the monsters pack were a by-name subset of the 75 templates — and
both have been replaced by a single `cyberpunk-monsters` pack holding the 78
converted statblocks. Those come from a converter maintained outside this repo;
their finished JSON is dropped into `src/packs/cyberpunk-monsters/` and built
from there.

Note that `pack` replaces a compendium rather than merging into it, so a partial
drop silently removes anything missing from the source directory. To add rather
than replace, `unpack` first so you are working from the full set.

## Releasing

A clone of this repo contains no compendium data, so a release has to be
*built* — it cannot be a zip of the git tree.
`.github/workflows/release.yml` builds the packs, checks that every pack with
JSON sources actually produced LevelDB data, stamps the version into
`module.json`, zips the module with `packs/` included, and attaches
`module.zip` and `module.json` to a GitHub release.

### The version is not stored in the repo

`module.json` carries a `version` of `0.0.0`. That is a deliberate placeholder:
Foundry requires the field, but the real version is resolved at build time and
written into the `module.json` that ships. **The release history is the source
of truth** — use `gh release list`.

The placeholder is `0.0.0` rather than a stale real number so that nothing
invites you to trust it.

| How you release | Version used |
|---|---|
| push to `main` | patch bump from the latest release (`1.1.7` → `1.1.8`) |
| push a `v*` tag | that exact version — for minor and major bumps |
| run the workflow manually | the version you type, or a patch bump if blank |

So patch releases are automatic and deliberate bumps are explicit:

```bash
git tag v2.0.0 origin/main && git push origin v2.0.0
```

Auto-patching then continues from there: `2.0.1`, `2.0.2`.

Put `[skip ci]` in a commit message to push to `main` without cutting a release.

On the automatic path the tag does not exist yet, so the release creates it at
that commit. Tags created with `GITHUB_TOKEN` do not trigger workflows, which is
what stops a release from triggering another release. A tag you push yourself
uses your own credentials and does fire normally — which is exactly why the
explicit path works.

Until the first release exists there is nothing to bump from, so the workflow
falls back to the `INITIAL_VERSION` it declares.

### Install URLs

`module.json` points both `manifest` and `download` at
`releases/latest/download/`, so Foundry's update check reads the newest
release's manifest rather than whatever happens to be on `main`.

### Why the verification step exists

Before this workflow, `download` pointed at `archive/refs/heads/main.zip`, a zip
of the git tree. Since `packs/` is gitignored, every install from that manifest
URL produced a module with 17 empty compendiums. Shipping that again should fail
the build, not reach users.

The zip excludes `LOCK` and `LOG` by exact name, never `*.log` — the numbered
`*.log` files are LevelDB's write-ahead log and can hold documents not yet
compacted into a `.ldb`.
