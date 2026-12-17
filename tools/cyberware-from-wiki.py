#!/usr/bin/env python3
"""
Generate cyberpunk-cyberware item JSON from the Obsidian wiki.

The wiki is the ruleset authority, so every description, tier split and price
here is read out of content/System Updates/Cyberware/*.md rather than retyped.
Mechanics that are a flat, always-on number become an Active Effect, and every
ability with a pool of uses becomes a Utility activity carrying that pool;
everything else stays in the description, to be applied at the table.

Batches group the families by item shape, so a pattern can be reviewed in
Foundry before it is applied to all 52 items:

  1  passive implants -- no attack, no charge pool
  2  anything that makes an attack
  3  anything with a charge pool to track

Usage:  python3 tools/cyberware-from-wiki.py <batch>    batch in {1,2,3,all}

Re-running is safe: ids are derived from the family and tier, so a regeneration
overwrites in place rather than creating new documents.
"""

import hashlib, html, json, pathlib, re, sys

WIKI = pathlib.Path(
    "/Users/seanma/code-repos/cyberpunk-dnd5e-wiki/content/System Updates/Cyberware")
OUT = pathlib.Path("/Users/seanma/code-repos/cyberpunk-5e/src/packs/cyberpunk-cyberware")
ICONS = "modules/cyberpunk-5e/assets/cyberware_icons"
# One compendium folder per tier. The pack previously pointed every item at a
# single folder id that no folder document ever defined, so Foundry quietly
# showed all 52 at the root -- the folders are generated here now, which is what
# makes the compendium readable.
TIERS = (1, 2, 3, 4)

# Ids of the items already in the pack, so a regeneration keeps them stable.
# Changing an _id makes Foundry treat the document as new and breaks every
# actor sheet and compendium link that referenced the old one.
EXISTING = {
    ("Cyberclaws", 1): "1YAv7SVzF5DTkc04",
    ("Encephalon", 1): "uC2Y3jKnuAICLrO0",
    ("Hydraulic Jacks", 1): "j7v5cw7XIu1XPqCQ",
    ("Immune System Booster", 1): "nzQIwwNItZYLxexz",
    ("Integrated Grapple Gun", 1): "m9zB7s27GIf8lr37",
    ("Muscle Reinforcement", 1): "hQYce9wKQoKEUQ0c",
    ("Sensory Enhancement", 1): "HETXVFQqO2c0b2Sd",
    ("Smartgun Augment", 1): "I89RVqMwf2pkcSTq",
    ("Subdermal Plating", 1): "f1CKEYlJ0JhOQtAW",
}

ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"


def doc_id(family, tier):
    """A stable 16-character Foundry id, so reruns do not churn ids."""
    if (family, tier) in EXISTING:
        return EXISTING[(family, tier)]
    digest = hashlib.sha256(f"cyberware|{family}|{tier}".encode()).digest()
    n = int.from_bytes(digest, "big")
    out = []
    for _ in range(16):
        n, r = divmod(n, len(ALPHABET))
        out.append(ALPHABET[r])
    return "".join(out)


# ---------------------------------------------------------------- markdown

def inline(text):
    """Wiki markdown inline -> the HTML the pack stores."""
    # [[Page#Anchor|Display]] / [[Page]] -> plain text; the pack carries no links
    def link(m):
        target, _, display = m.group(1).partition("|")
        if display:
            return display
        return target.split("#")[-1].split("/")[-1]
    text = re.sub(r"\[\[([^\]]+)\]\]", link, text)
    # Escape first, then put the emphasis tags back in.
    text = html.escape(text, quote=False)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(?<!\*)\*([^*]+?)\*(?!\*)", r"<em>\1</em>", text)
    return text


def paragraphs(block):
    return [p.strip() for p in re.split(r"\n\s*\n", block.strip()) if p.strip()]


def parse(path):
    """-> {"name", "intro": [p], "tiers": {n: [p]}, "cost": {n: int}}"""
    raw = path.read_text()
    body = re.sub(r"\A---\n.*?\n---\n", "", raw, flags=re.S)
    # Most pages quote the title; a couple do not.
    name = re.search(r'^title:\s*"?(.+?)"?\s*$', raw, re.M).group(1)

    cost = {}
    cost_block = re.search(r"^## Cost\b(.*)\Z", body, re.S | re.M)
    if cost_block:
        for tier, amount in re.findall(r"^\|\s*(\d)\s*\|\s*([\d,]+) cp\s*\|",
                                       cost_block.group(1), re.M):
            cost[int(tier)] = int(amount.replace(",", ""))
    body = re.sub(r"^## Cost\b.*\Z", "", body, flags=re.S | re.M)

    # Split on the tier headings, keeping the heading with its block.
    parts = re.split(r"(?m)^(?=\*\*Tier \d\.\*\*)", body)
    intro = paragraphs(parts[0])
    tiers = {}
    for part in parts[1:]:
        tier = int(re.match(r"\*\*Tier (\d)\.\*\*", part).group(1))
        tiers[tier] = paragraphs(part)
    return {"name": name, "intro": intro, "tiers": tiers, "cost": cost}


class carry:
    """A composed paragraph that is a verbatim copy of another tier's.

    Written out by hand, such a copy goes stale the moment the wiki rewords the
    paragraph it was copied from -- which is how Encephalon tier 3 ended up
    still carrying the old wording of tier 1's ability. A carry() is resolved
    from the page at build time instead, so a reword flows through.

    The paragraph is found by its opening words rather than its position, so
    inserting a paragraph above it does not silently swap in the wrong one. If
    the prefix stops matching exactly one paragraph the build fails, which is
    the right outcome: somebody has to re-read the tier.
    """

    def __init__(self, tier, prefix):
        self.tier = tier
        self.prefix = prefix

    def resolve(self, family, page):
        label = re.compile(rf"^\*\*Tier {self.tier}\.\*\*\s*")
        found = [label.sub("", p) for p in page["tiers"].get(self.tier, [])
                 if label.sub("", p).startswith(self.prefix)]
        if len(found) != 1:
            raise SystemExit(
                f"{family} carries a paragraph from tier {self.tier} starting "
                f"{self.prefix!r}, but {len(found)} paragraphs there match. "
                f"The wiki reworded it -- re-read the tier and update COMPOSED.")
        return found[0]


# Tiers the wiki writes as a delta, restated so the item stands on its own.
# Each entry is the tier's paragraphs in order, without the "Tier N." label;
# the earlier tier's wording is carried over verbatim except where this tier
# changes it, and a rule an "except" clause removes is simply left out.
COMPOSED = {
    ("Chameleon Skin", 3): [
        carry(2, "As an action, you can turn invisible."),
        "The invisibility ends early if you take damage or start your turn in "
        "an area with strong wind; when it ends this way, you become visible, "
        "and the cyberware doesn't work again until the end of your next turn.",
    ],
    ("Chameleon Skin", 4): [
        "As an action or a bonus action, you can turn invisible. Anything you "
        "are wearing or carrying is invisible with you. The cyberware can keep "
        "you invisible for up to 1 hour, all at once or in several shorter "
        "periods, each using a minimum of 1 minute of the duration. You can end "
        "the invisibility early as a bonus action. The cyberware regains all of "
        "its duration daily at dawn.",
        "Nothing ends the invisibility early: neither attacking, nor casting a "
        "spell, nor taking damage, nor starting your turn in an area with "
        "strong wind.",
    ],
    ("Dermal Barrier", 3): [
        "You can deploy or retract your barrier as a bonus action. While the "
        "barrier is deployed your speed is reduced by 10 feet, and at the end "
        "of each of your turns, you decide which way a 90-foot cone faces and "
        "whether the cone is active. You have three-quarters cover against "
        "attacks and effects from creatures and [[Vehicles|vehicles]] in the "
        "cone. Creatures of your choice within 5 feet of you also benefit from "
        "this cover.",
    ],
    ("Encephalon", 3): [
        "You gain a +4 bonus to Intelligence ability checks and Intelligence "
        "saving throws. While you have this [[System Updates/Cyberware/index|"
        "cyberware]] installed, you gain proficiency with one skill. When you "
        "roll initiative, you can make an Intelligence check instead of a "
        "Dexterity check.",
        carry(1, "When you make an ability check or saving throw"),
        carry(3, "Additionally, you can activate your AI's prediction"),
    ],
    ("Jet Boosters", 3): [
        carry(2, "You have a flying speed equal to your walking speed."),
        "As a bonus action, you can double your flying speed for 1 minute, "
        "without using any of your flying capability. You can't use this "
        "ability again until you finish a short or long rest.",
        "You can hover, and you have advantage on any ability check or saving "
        "throw you make to avoid being knocked prone while flying.",
    ],
    ("Limbic Regulator", 3): [
        "You gain a +4 bonus to Wisdom ability checks and Wisdom saving "
        "throws, and you are immune to the charmed and frightened conditions. "
        "While you have half your hit points or fewer, you gain temporary hit "
        "points equal to twice your proficiency bonus at the start of each of "
        "your turns. Because you can't feel much through this "
        "[[System Updates/Cyberware/index|cyberware]], you have disadvantage "
        "on Wisdom (Perception) checks that rely on touch.",
        carry(3, "Additionally, when you fail an Intelligence, Wisdom, or "
                 "Charisma saving throw"),
    ],
    ("Platelet Factory", 3): [
        "When you take damage, you can use your reaction to gain temporary hit "
        "points equal to the damage taken. These temporary hit points last for "
        "1 hour. You can use this ability a number of times equal to your "
        "proficiency bonus, and you regain all expended uses when you finish a "
        "long rest.",
    ],
    ("Sensory Enhancement", 2): [
        "You have darkvision out to a range of 120 feet. If you already have "
        "darkvision, the range increases by 90 feet. You have advantage on "
        "saving throws against effects which would blind you. You have "
        "advantage on Wisdom (Perception) checks that rely on sight. You see "
        "invisible creatures and objects as if they were visible. You can't be "
        "surprised while you are conscious.",
    ],
    ("Sensory Enhancement", 3): [
        "You have darkvision out to a range of 120 feet. If you already have "
        "darkvision, the range increases by 90 feet. You have blindsight out "
        "to a range of 120 feet. You have advantage on saving throws against "
        "effects which would blind you. You have advantage on Wisdom "
        "(Perception) checks that rely on sight or hearing. You see invisible "
        "creatures and objects as if they were visible. You can't be surprised "
        "while you are conscious.",
    ],
    ("Sensory Enhancement", 4): [
        "You have darkvision out to a range of 120 feet. If you already have "
        "darkvision, the range increases by 90 feet. You have blindsight and "
        "truesight out to a range of 120 feet. You have advantage on saving "
        "throws against effects which would blind you. You have advantage on "
        "Wisdom (Perception) checks that rely on sight or hearing. You see "
        "invisible creatures and objects as if they were visible. You can't be "
        "surprised while you are conscious.",
        "In addition, as an action, you gain the ability to see through solid "
        "objects (except lead) to a range of 30 feet for 1 minute. During that "
        "time, you perceive objects and creatures as transparent outlines. Once "
        "you use the cyberware in this manner, you can't use it again until you "
        "finish a short or long rest.",
    ],
    ("Subdermal Plating", 2): [
        carry(1, "You gain a +1 bonus to AC."),
        "In addition, when you take damage of a type other than psychic damage, "
        "you can use your reaction to gain resistance to the damage type for 1 "
        "minute. You can't use this ability again until you finish a short or "
        "long rest.",
    ],
    ("Subdermal Plating", 3): [
        carry(1, "You gain a +1 bonus to AC."),
        "In addition, when you take damage of a type other than psychic damage, "
        "you can use your reaction to gain resistance to the damage type for 1 "
        "minute. You can't use this ability again until you finish a short or "
        "long rest.",
        "Additionally, at the start of each of your turns, you regain hit points "
        "equal to your proficiency bonus if you have at least 1 hit point.",
    ],
    ("Tailored Pheromones", 3): [
        "You gain a +4 bonus to Charisma ability checks and Charisma saving "
        "throws.",
        "As an action, you can target one humanoid of your choice within 5 feet "
        "of you with your pheromones, forcing it to make a DC 15 Wisdom saving "
        "throw. It must breathe air to be affected. The target can be hostile, "
        "though it has advantage on the saving throw if you or your companions "
        "are fighting it. If it fails the saving throw, it is charmed by you "
        "for one hour or until you or your companions do anything harmful to "
        "it. The charmed creature regards you as a friendly acquaintance.",
        carry(1, "If a creature's saving throw is successful"),
        carry(1, "You can use this ability a number of times"),
        carry(3, "Additionally, as an action, you can exude a cloud"),
    ],
    # ---- batch 2 --------------------------------------------------------
    ("Cyberarms", 2): [
        carry(1, "When you hit a creature with an unarmed strike"),
        "Your unarmed strikes made with your cyberarms count as magical for "
        "the purpose of overcoming resistance and immunity to nonmagical "
        "attacks and damage, and you gain a +1 bonus to attack and damage "
        "rolls with them.",
    ],
    ("Cyberarms", 3): [
        carry(1, "When you hit a creature with an unarmed strike"),
        "Your unarmed strikes made with your cyberarms count as magical for "
        "the purpose of overcoming resistance and immunity to nonmagical "
        "attacks and damage, and you gain a +2 bonus to attack and damage "
        "rolls with them.",
        "In addition, your cyberarms have 5 charges. When you hit a "
        "creature with an unarmed strike made with your cyberarms, you "
        "can expend 1 charge to deal an extra 2d6 thunder damage to "
        "it and push it up to 10 feet away from you. The "
        "cyberarms regain 1d4 + 1 expended charges daily at dawn.",
    ],
    ("Cyberarms", 4): [
        carry(1, "When you hit a creature with an unarmed strike"),
        "Your unarmed strikes made with your cyberarms count as magical for "
        "the purpose of overcoming resistance and immunity to nonmagical "
        "attacks and damage, and you gain a +3 bonus to attack and damage "
        "rolls with them.",
        "In addition, your cyberarms have 5 charges. When you hit a "
        "creature with an unarmed strike made with your cyberarms, you "
        "can expend 1 charge to deal an extra 4d6 thunder damage to "
        "it, push it up to 20 feet away from you, and knock it prone. The "
        "cyberarms regain 1d4 + 1 expended charges daily at dawn.",
    ],
    ("Cyberclaws", 2): [
        carry(1, "Unless you have these weapons drawn"),
        carry(1, "While you have both claws drawn"),
        "The claws are enhanced with magic reinforced steel, and count "
        "as magical weapons with +1 to attack and damage rolls.",
    ],
    ("Cyberclaws", 3): [
        carry(1, "Unless you have these weapons drawn"),
        carry(1, "While you have both claws drawn"),
        "The claws are enhanced with magic reinforced steel, and count "
        "as magical weapons with +2 to attack and damage rolls.",
        "The weapon has 5 charges. When you hit a creature with the "
        "claws, you can expend one charge to deal 2d6 poison damage "
        "to the creature. The claws regain 1d4 + 1 expended charges at "
        "the end of a long rest.",
    ],
    ("Cyberclaws", 4): [
        carry(1, "Unless you have these weapons drawn"),
        carry(1, "While you have both claws drawn"),
        "The claws are enhanced with magic reinforced steel, and count "
        "as magical weapons with +3 to attack and damage rolls.",
        "The weapon has 5 charges. When you hit a creature with the "
        "claws, you can expend one charge to deal 4d6 poison damage "
        "to the creature. The claws regain 1d4 + 1 expended charges at "
        "the end of a long rest.",
    ],
    ("Hydraulic Jacks", 2): [
        carry(1, "Your movement speed increases by 10 feet"),
        "Additionally, your legs become natural weapons with the finesse "
        "property, which you can use to make unarmed strikes. If you hit "
        "with it, you deal bludgeoning damage equal to 1d6 + your Strength "
        "or Dexterity modifier (your choice).",
        carry(2, "When you use your reaction to take no damage from falling"),
    ],
    ("Hydraulic Jacks", 3): [
        carry(1, "Your movement speed increases by 10 feet"),
        "Additionally, your legs become natural weapons with the finesse "
        "property, which you can use to make unarmed strikes. If you hit "
        "with it, you deal bludgeoning damage equal to 1d6 + your Strength "
        "or Dexterity modifier (your choice).",
        carry(2, "When you use your reaction to take no damage from falling"),
        "Difficult terrain doesn't cost you extra movement, and you can "
        "move up, down, and across vertical surfaces and upside down along "
        "ceilings, while leaving your hands free. You have a climbing speed "
        "equal to your walking speed.",
    ],

    # The only batch 3 tier that defers. Its first paragraph cannot carry()
    # from tier 2, because tier 3 is precisely a rewrite of tier 2's two
    # numbers -- 20 charges instead of 10, and 2d8+4 instead of 1d8+2.
    ("Internal Battery", 3): [
        "This cyberware has 20 charges. You can spend 2 charges to Dash as a "
        "bonus action. When you hit a target with a melee attack, you can "
        "spend up to 3 charges and deal 1d6 lightning damage per charge. If "
        "you take a minimum of 4 lightning damage in a turn, you can regain a "
        "charge. If you spend 10 minutes connected to a power source, such as "
        "a wall outlet or a vehicle battery, you regain charges equal to half "
        "this cyberware's maximum number of charges. Once you do so, you "
        "can't do it again until you finish a short or long rest. You regain "
        "2d8+4 charges over the course of a long rest.",
        carry(3, "Additionally, when you are reduced to 0 hit points"),
    ],
}

DEFERS = re.compile(r"[Pp]revious tiers? appl")


def tier_text(family, tier, page):
    """This tier's paragraphs, with no tier label on the first one.

    The wiki writes higher tiers as deltas -- "Previous tier applies, except
    ..." -- which reads fine on a page where tier 1 is directly above, but a
    compendium item is read on its own. So any tier that defers to an earlier
    one is rewritten in COMPOSED below to state its own rules in full, and a
    tier that defers without an entry there is a hard error rather than an item
    that silently ships half its rules.
    """
    composed = COMPOSED.get((family, tier))
    if composed:
        composed = [p.resolve(family, page) if isinstance(p, carry) else p
                    for p in composed]
    paragraphs_ = composed if composed else [
        re.sub(rf"^\*\*Tier {tier}\.\*\*\s*", "", p)
        for p in page["tiers"][tier]
    ]
    if not composed and any(DEFERS.search(p) for p in paragraphs_):
        raise SystemExit(
            f"{family} tier {tier} defers to an earlier tier and has no entry "
            f"in COMPOSED; a compendium item has to carry its own rules.")
    return paragraphs_


def description(family, page, tier):
    """Intro prose plus this tier's own paragraphs, as stored HTML."""
    out = [f"<p>{inline(p)}</p>" for p in page["intro"]]
    for i, p in enumerate(tier_text(family, tier, page)):
        text = inline(p)
        if i == 0:
            # The label's trailing space sits inside the <strong>, as Foundry's
            # own editor writes it.
            text = f"<strong>Tier {tier}. </strong>{text}"
        out.append(f"<p>{text}</p>")
    return "".join(out)


# ---------------------------------------------------------------- effects

# Formula fields hold a string, and ADD mode concatenates rather than summing.
# A bare "2" and a bare "1" from two attuned implants would read "21", so every
# formula bonus is written signed: "+2" and "+1" concatenate to "+2+1", which
# simplifyBonus() evaluates to 3. dnd5e's own FORMULA_FIELDS set covers
# system.attributes.ac.bonus, which is not in the schema proper.
def formula(key, amount, priority=20):
    return {"key": key, "mode": 2, "value": f"{amount:+d}", "priority": priority}


def ability_bonus(ability, amount):
    """A flat bonus to one ability's checks and saves."""
    return [
        formula(f"system.abilities.{ability}.bonuses.check", amount),
        formula(f"system.abilities.{ability}.bonuses.save", amount),
    ]


def save_bonus(abilities, amount):
    return [formula(f"system.abilities.{a}.bonuses.save", amount)
            for a in abilities]


def darkvision(base, floor):
    """Add `base`, then raise to at least `floor` -- the pack's existing idiom."""
    return [
        {"key": "system.attributes.senses.darkvision", "mode": 2,
         "value": str(base), "priority": 10},
        {"key": "system.attributes.senses.darkvision", "mode": 4,
         "value": str(floor), "priority": 20},
    ]


def climb(distance):
    """A climbing speed, raised to at least `distance`.

    The effect is suppressed unless the item is equipped and attuned, which for
    a weapon means drawn -- close enough to the wiki's "while you have both
    claws drawn".
    """
    return [{"key": "system.attributes.movement.climb", "mode": 4,
             "value": str(distance), "priority": 20}]


def climb_walk():
    """A climbing speed equal to the walking speed, whatever it currently is.

    This is the one effect in the pack that needs DAE: core dnd5e resolves
    `@`-references only for the eleven keys in ActiveEffect5e.FORMULA_FIELDS,
    and movement is not among them, so the value would cast to NaN. Worse,
    `movement.climb` starts as null and dnd5e turns an UPGRADE on a null into
    an OVERRIDE, so without DAE the NaN is *written* and the sheet shows a
    broken climbing speed. That is why module.json requires DAE rather than
    merely suggesting it.

    The priority sits above the walk bonuses (which ride at 20, the default
    `mode * 10` for ADD) so that DAE resolves this after they have landed:
    Hydraulic Jacks' own +10 must be in the walking speed before it is copied.
    """
    return [{"key": "system.attributes.movement.climb", "mode": 4,
             "value": "@attributes.movement.walk", "priority": 40}]


class suspended:
    """Changes that become their own effect, switched OFF until the player says.

    Most cyberware is passive, so its effect is always live while the implant is
    equipped and attuned. A few abilities are instead something you spend: Jet
    Boosters' flight runs off a 4-hour capability that recharges 2 hours per 12
    idle, and nothing in dnd5e tracks that. Shipping the flying speed always-on
    would read as unlimited flight, so it ships `disabled: true` and the player
    toggles it on the actor's effects tab for as long as the jets are firing.

    That is the surface-don't-enforce line: the number is there to switch on, and
    the duration stays the table's business.
    """

    def __init__(self, name, changes):
        self.name = name
        self.changes = changes


def fly_walk():
    """A flying speed equal to the walking speed. Needs DAE, as climb_walk does."""
    return [{"key": "system.attributes.movement.fly", "mode": 4,
             "value": "@attributes.movement.walk", "priority": 40}]


def hover():
    return [{"key": "system.attributes.movement.hover", "mode": 5,
             "value": "true", "priority": 20}]


def sense(kind, distance):
    return [{"key": f"system.attributes.senses.{kind}", "mode": 4,
             "value": str(distance), "priority": 20}]


def immunity(*conditions):
    return [{"key": "system.traits.ci.value", "mode": 2, "value": c,
             "priority": 20} for c in conditions]


# ------------------------------------------------------------- activities

# Every ability with a pool to track becomes a Utility activity, so the sheet
# shows a button with the uses on it instead of asking the player to remember.
# Only pools dnd5e can actually recover are modelled: a rest period, a daily
# recharge, or a fixed count the player resets by hand. A cooldown measured in
# turns (Laser Designator) has no matching recovery period and stays in the
# description.
#
# An item with one pool keeps it on the item, which is where the inventory row
# reads it from; an item with two independent pools gives each activity its own,
# because one counter cannot serve both.

def act(kind, name, activation, max_uses=None, period=None, *, condition="",
        scaling_max=None, cone=None, radius=None, recover=None, payload=None,
        cost=None, range_ft=None):
    """One activated ability.

    `kind` is the activity type: "utility" for a card and a pool, "attack" for
    something that rolls to hit, "damage" for a rider on a hit that is already
    rolled. `max_uses` is the pool; None means the ability has no pool to track
    and the activity is there for its attack, its area or its card alone.
    `period` is a key of DND5E.limitedUsePeriods ("sr", "lr", "dawn"); None
    means nothing restores it automatically, and `recover` makes recovery roll
    that formula instead of refilling the pool. `scaling_max` allows a single
    activation to spend several uses at once. `cone` and `radius` give the
    activity a measured template in feet, originating on the user.

    `cost` is how many charges the ability draws from the item's shared pool
    (see CHARGES), which is a different thing from `max_uses`: batch 3's
    implants carry one bank of charges that every ability spends at its own
    rate, and an ability can have both -- Internal Battery's defibrillator
    expends charges *and* fires once per long rest.
    """
    return {"kind": kind, "name": name, "activation": activation,
            "max": max_uses, "period": period, "condition": condition,
            "scaling_max": scaling_max, "recover": recover, "cost": cost,
            "range_ft": range_ft, "payload": payload or {},
            "template": (("cone", cone) if cone else
                         ("radius", radius) if radius else None)}


def use(name, activation, max_uses=None, period=None, **kw):
    return act("utility", name, activation, max_uses, period, **kw)


def dmg(number, denomination, damage_type, bonus=""):
    """One damage part."""
    return {"number": number, "denomination": denomination, "bonus": bonus,
            "types": [damage_type] if damage_type else [],
            "custom": {"enabled": False, "formula": ""},
            "scaling": {"mode": "", "number": 1, "formula": ""}}


def strike(name, activation="action", max_uses=None, period=None, *,
           parts=(), include_base=True, attack_type=("", ""), range_ft=None,
           **kw):
    """An attack roll. On a weapon, include_base rolls the weapon's own damage.

    `attack_type` is (melee|ranged, weapon|unarmed|spell); left blank, the item
    decides, which only works for a weapon. `range_ft` is needed for a ranged
    attack on an item that carries no range of its own.
    """
    payload = {
        "attack": {"ability": "", "bonus": "", "critical": {"threshold": None},
                   "flat": False,
                   "type": {"value": attack_type[0],
                            "classification": attack_type[1]}},
        "damage": {"critical": {"bonus": ""}, "includeBase": include_base,
                   "parts": list(parts)},
    }
    if range_ft:
        payload["range"] = {"value": range_ft, "units": "ft", "special": "",
                            "override": True}
    return act("attack", name, activation, max_uses, period, payload=payload,
               **kw)


def rider(name, activation, max_uses=None, period=None, *, parts=(), **kw):
    """Extra damage on a hit that has already been rolled."""
    return act("damage", name, activation, max_uses, period, payload={
        "damage": {"critical": {"allow": False, "bonus": ""},
                   "parts": list(parts)},
    }, **kw)


def per_charge(number, denomination, damage_type):
    """A damage part that grows by one die for each extra charge spent.

    dnd5e feeds the number of *additional* uses consumed in as the scaling
    step, so a base of one die plus `scaling.number = 1` reads as the wiki's
    "1d6 per charge": one charge rolls 1d6, three roll 3d6.
    """
    part = dmg(number, denomination, damage_type)
    part["scaling"] = {"mode": "whole", "number": 1, "formula": ""}
    return part


def saving_throw(name, activation, ability, dc, *, max_uses=None, period=None,
                 **kw):
    """An ability that makes its target save. The DC is flat, not derived.

    `save.dc.calculation` is left empty on purpose: dnd5e reads the DC from
    `formula` only when no calculation is named, which is what a fixed DC 15
    needs -- the implant's DC does not scale with the wearer.
    """
    return act("save", name, activation, max_uses, period, payload={
        "damage": {"onSave": "none", "parts": []},
        "save": {"ability": [ability],
                 "dc": {"calculation": "", "formula": str(dc)}},
    }, **kw)


# Reused verbatim across the tiers that restate an earlier tier's ability.
SHOVE = use("Hydraulic Shove", "special", "1", "sr",
            condition="When you hit a creature with a melee attack.")
CLOTTING = use("Rapid Clotting", "reaction", "@prof", "lr",
               condition="When you take damage.")
RESISTANCE = use("Adaptive Resistance", "reaction", "1", "sr",
                 condition="When you take damage of a type other than psychic.")
SUBSTITUTE = use("Substitute Intelligence", "special", "1", "sr",
                 condition="When you make an ability check or saving throw that "
                           "uses an ability other than Intelligence.")
CHARM = use("Pheromone Charm", "action", "@prof", "lr")
REACTION = use("Take an Additional Reaction", "special", "1", "lr")
DOUBLE_SPEED = use("Double Your Flying Speed", "bonus", "1", "sr")
# No pool, but the cover it grants depends on which way a 90-foot cone faces,
# so the activity is worth having for the measured template alone. Using it
# again re-places the cone, which is the end-of-turn decision the rule asks for.
BARRIER = use("Deploy or Aim the Barrier", "bonus", cone=90,
              condition="Retracting it is also a bonus action. At the end of "
                        "each of your turns you decide which way the cone "
                        "faces and whether it is active.")


CYBERARM = strike("Cyberarm Unarmed Strike",
                  attack_type=("melee", "unarmed"))
CLAWS = strike("Claws")
PISTON_KICK = strike("Piston Kick", attack_type=("melee", "unarmed"))
FALLING_SLAM = strike(
    "Falling Slam", "reaction", "1", "sr", attack_type=("melee", "unarmed"),
    condition="When you use your reaction to take no damage from falling. Add "
              "1d6 to the damage for every 10 feet you fell.")


def piston_strike(dice, feet):
    return rider(
        "Piston Strike", "special", "5", "dawn", recover="1d4 + 1",
        parts=[dmg(int(dice[0]), 6, "thunder")],
        condition=f"When you hit with an unarmed strike made with your "
                  f"cyberarms. Also pushes the target up to {feet} feet away"
                  f"{', and knocks it prone' if feet == 20 else ''}.")


def poison_charge(dice):
    return rider(
        "Poison Charge", "special", "5", "lr", recover="1d4 + 1",
        parts=[dmg(dice, 6, "poison")],
        condition="When you hit a creature with the claws.")


def invisibility(minutes):
    return use(
        "Turn Invisible", "action", str(minutes), "dawn",
        condition=f"Each use spends 1 minute of the {minutes} minutes of "
                  "duration; the cyberware regains all of it daily at dawn.",
        scaling_max=str(minutes))


# A bank of charges shared by every ability on the item: (max, recovery, period).
# Each of these recovers by rolling dice rather than refilling, so the pool is
# rarely full -- which is the point of the mechanic.
CHARGES = {
    ("EMP Projector", 2): (10, "1d8 + 2", "lr"),
    ("Hologram Projector", 2): (10, "1d8 + 2", "lr"),
    ("Internal Battery", 2): (10, "1d8 + 2", "lr"),
    ("Internal Battery", 3): (20, "2d8 + 4", "lr"),
    ("Warp Cortex", 3): (12, "2d4 + 2", "dawn"),
}


# The SRD spells these implants reproduce, from the system's own pack, so no
# module is needed to resolve them. The wiki was reworded to stay inside the
# SRD; anything added here that is not in dnd5e.spells brings a dependency with
# it, which is why the ids are pinned rather than looked up by name.
SPELLS = {
    "Blink": "GSvLWcdCZLQkilXT",
    "Blur": "UDUnlfPsOAbq2RSE",
    "Dimension Door": "A4RsPuSvB9wFtz1j",
    "Disguise Self": "A3q2gTNqG6fvNGrv",
    "Major Image": "nslx2nT3p4lNkmdp",
    "Mirror Image": "X4c8xCkmF8U9HUMz",
    "Misty Step": "wqfAVANuQonNBgnL",
    "Programmed Illusion": "bA2sk9eMKBeY7EPD",
    "Silent Image": "BrBZdCCrJRIVg7YX",
}


def spell_cast(label, spell, cost=None, activation="action", *, save_dc=None,
               **kw):
    """Cast a real spell from the item, spending charges rather than a slot.

    dnd5e wires this up through the item: using the cached spell finds this
    activity again by its `cachedFor` flag, applies *this* activity's
    consumption, and -- because a linked activity exists -- skips spell slot
    consumption entirely. So the charges come off the bank and the wearer's own
    spellcasting is untouched, which is what cyberware should do.

    `label` is the button's name and wins over the spell's: the activity reads
    `this._source.name || spell.name`, so a hologram can stay a "Mimic" while
    still running the real spell. The default `properties` strip the verbal,
    somatic and material components, since an implant has none.
    """
    return act("cast", label, activation, cost=cost, payload={
        "spell": {
            "ability": "",
            "challenge": {"attack": None, "save": save_dc,
                          "override": save_dc is not None},
            "level": None,
            "properties": ["vocal", "somatic", "material"],
            # The implant is not a spellcaster, so the spell does not belong in
            # the wearer's spellbook -- it is reached from the item alone.
            "spellbook": False,
            "uuid": f"Compendium.dnd5e.spells.Item.{SPELLS[spell]}",
        },
    }, **kw)


def mimic(spell, cost=None, **kw):
    """A hologram of a spell: the real spell's effects, under an honest name.

    The wiki is firm that these are not magic -- counterspell and dispel magic
    do nothing to them -- so the button says "Mimic", and remembering what that
    means at the table is the GM's job, not the sheet's. The holograms use a
    fixed save DC of 15 whoever is wearing the projector.
    """
    return spell_cast(f"Mimic {spell}", spell, cost, save_dc=15, **kw)


def warp(spell, cost, activation="action"):
    return spell_cast(f"Cast {spell}", spell, cost, activation,
                      condition="Attacks against you have disadvantage until "
                                "the end of your next turn.")


# Internal Battery's two staples, identical at both tiers.
DASH = use("Dash", "bonus", cost=2)
SHOCK = rider("Shock the Target", "special", cost=1, scaling_max="3",
              parts=[per_charge(1, 6, "lightning")],
              condition="When you hit a target with a melee attack. Up to 3 "
                        "charges, dealing 1d6 lightning damage per charge.")


ACTIVITIES = {
    ("Auto-Injector", 1): [use(
        "Inject a Dose", "bonus", "3",
        condition="No action required when you roll initiative. Loading a dose "
                  "takes an action; reset the uses by hand when you reload.",
        scaling_max="3")],
    ("Bone Lacing", 1): [use(
        "Deflect a Critical Hit", "reaction", "1", "sr",
        condition="When you suffer a critical hit from an attack.")],
    ("Bone Lacing", 3): [use(
        "Cling to Life", "special", "1", "lr",
        condition="When you are reduced to 0 hit points and are not killed "
                  "outright.")],
    ("Chameleon Skin", 2): [invisibility(10)],
    ("Chameleon Skin", 3): [invisibility(10)],
    ("Chameleon Skin", 4): [invisibility(60)],
    ("Dermal Barrier", 2): [BARRIER],
    ("Dermal Barrier", 3): [BARRIER],
    ("Elastic Joints", 2): [use(
        "Succeed on a Dexterity Save", "reaction", "1", "sr",
        condition="When you fail a Dexterity saving throw.")],
    ("Encephalon", 1): [SUBSTITUTE],
    ("Encephalon", 3): [SUBSTITUTE,
                        use("Prediction Algorithm", "bonus", "1", "lr")],
    ("Immune System Booster", 1): [use(
        "Flush Your System", "reaction", "1", "sr",
        condition="When you take poison damage.")],
    ("Jet Boosters", 2): [use(
        "Double Your Flying Speed", "bonus", "1", "sr",
        condition="Spends 1 hour of your flying capability.")],
    ("Jet Boosters", 3): [DOUBLE_SPEED],
    ("Limbic Regulator", 3): [use(
        "Succeed on a Mental Save", "reaction", "1", "sr",
        condition="When you fail an Intelligence, Wisdom, or Charisma saving "
                  "throw.")],
    ("Muscle Reinforcement", 1): [SHOVE],
    ("Muscle Reinforcement", 3): [SHOVE,
                                  use("Release the Limiters", "bonus", "1", "lr")],
    ("Neural Burst", 4): [use("Neural Burst", "reaction", "1", "sr")],
    ("Platelet Factory", 1): [CLOTTING],
    ("Platelet Factory", 3): [CLOTTING],
    ("Sensory Enhancement", 4): [use("See Through Objects", "action", "1", "sr")],
    ("Subdermal Plating", 2): [RESISTANCE],
    ("Subdermal Plating", 3): [RESISTANCE],
    ("Tailored Pheromones", 1): [CHARM],
    ("Tailored Pheromones", 3): [CHARM,
                                 use("Pheromone Cloud", "action", "1", "lr",
                                     radius=15)],
    ("Wired Reflexes", 1): [REACTION],
    ("Wired Reflexes", 3): [REACTION, use("Muscle Memory", "bonus", "1", "lr")],

    # ---- batch 2 --------------------------------------------------------
    ("Cyberarms", 1): [CYBERARM],
    ("Cyberarms", 2): [CYBERARM],
    ("Cyberarms", 3): [CYBERARM, piston_strike("2d6", 10)],
    ("Cyberarms", 4): [CYBERARM, piston_strike("4d6", 20)],
    ("Cyberclaws", 1): [CLAWS],
    ("Cyberclaws", 2): [CLAWS],
    ("Cyberclaws", 3): [CLAWS, poison_charge(2)],
    ("Cyberclaws", 4): [CLAWS, poison_charge(4)],
    ("Hydraulic Jacks", 2): [PISTON_KICK, FALLING_SLAM],
    ("Hydraulic Jacks", 3): [PISTON_KICK, FALLING_SLAM],
    ("Integrated Grapple Gun", 1): [
        use("Launch the Grappling Hook", "action",
            condition="An action or a bonus action. Up to 200 feet, and it "
                      "needs a free hand."),
        strike("Hook and Pull", "action", include_base=False, range_ft=30,
               attack_type=("ranged", "weapon"),
               condition="Replaces one attack of the Attack action. On a hit, "
                         "contest your Strength (Athletics) against the "
                         "target's Strength (Athletics) or Dexterity "
                         "(Acrobatics)."),
    ],

    # ---- batch 3 --------------------------------------------------------
    ("EMP Projector", 2): [
        use("Disable Nearby Machines", "action", cost=1, scaling_max="10",
            radius=30,
            condition="Machines within 30 feet stop working, and wireless and "
                      "radio connections are suppressed within 100 feet, for a "
                      "number of minutes equal to the charges spent."),
        saving_throw("Disrupt a Construct or Vehicle", "bonus", "con", 15,
                     cost=2, range_ft=100,
                     condition="A construct with the Electronics feature is "
                               "stunned until the end of your next turn, and "
                               "repeats the save at the end of each of its "
                               "turns. A vehicle has its speed reduced to 0 "
                               "and can take no actions or reactions until the "
                               "end of your next turn."),
    ],
    ("Hologram Projector", 2): [
        mimic("Silent Image", 1),
        mimic("Disguise Self", 1),
        mimic("Blur", 2),
        mimic("Mirror Image", 2),
        mimic("Major Image", 3),
        # No charge cost in the rules: it runs off a removed limb instead, and
        # lasts 48 hours rather than the spell's own duration.
        mimic("Programmed Illusion",
              condition="Requires an arm, leg, eye, or ear of yours that has "
                        "been removed, set down within 120 feet of the target. "
                        "Lasts 48 hours, and ends if the limb is moved out of "
                        "range or sight of the target. Costs no charges."),
    ],
    ("Internal Battery", 2): [DASH, SHOCK],
    ("Internal Battery", 3): [DASH, SHOCK, rider(
        "Defibrillating Discharge", "reaction", "1", "lr", cost=1,
        scaling_max="10", parts=[per_charge(1, 6, "lightning")],
        condition="When you are reduced to 0 hit points but not killed "
                  "outright: expend all charges and drop to 1 hit point "
                  "instead. If a melee attack triggered it, this deals 1d6 "
                  "lightning damage per charge expended to the attacker, to a "
                  "maximum of 10d6. Set the charges spent to match the bank."),
    ],
    ("Warp Cortex", 3): [
        warp("Misty Step", 2, "bonus"),
        warp("Blink", 3),
        warp("Dimension Door", 4),
        saving_throw("Quantum Swap", "bonus", "cha", 16, cost=5, range_ft=30,
                     condition="On a failed save you and the creature swap "
                               "places, so long as there is room for both. A "
                               "creature can willingly fail the save."),
    ],
}


def uses_data(spec):
    if spec["period"] and spec["recover"]:
        recovery = [{"period": spec["period"], "type": "formula",
                     "formula": spec["recover"]}]
    elif spec["period"]:
        recovery = [{"period": spec["period"], "type": "recoverAll",
                     "formula": ""}]
    else:
        recovery = []
    return {"spent": 0, "max": spec["max"], "recovery": recovery}


def template_fields(spec):
    """Range and target for an activity that places a measured template."""
    if not spec["template"]:
        return {}
    kind, size = spec["template"]
    return {
        "range": {"value": None, "units": "self", "special": "",
                  "override": True},
        "target": {
            "template": {"count": "1", "contiguous": False, "type": kind,
                         "size": str(size), "width": "", "height": "",
                         "units": "ft"},
            "affects": {"count": "", "type": "", "choice": False,
                        "special": ""},
            "override": True, "prompt": True,
        },
    }


def consumption_targets(spec, pool):
    """What one activation spends.

    An ability can spend from two places at once. Internal Battery's tier 3
    defibrillator draws charges from the item's bank *and* is limited to one use
    per long rest, so it carries an `itemUses` target for the charges and an
    `activityUses` target for the once-a-rest limit. Only the charge cost
    scales; the once-a-rest limit is spent exactly once however many charges go
    with it, which is why `scaling.mode` is set per target rather than globally.
    """
    targets = []
    if spec["cost"] is not None:
        targets.append({
            "type": "itemUses", "target": "", "value": str(spec["cost"]),
            "scaling": {"mode": "amount" if spec["scaling_max"] else "",
                        "formula": ""},
        })
    if spec["max"]:
        targets.append({
            "type": pool, "target": "", "value": "1",
            "scaling": {"mode": ("amount" if spec["scaling_max"]
                                 and spec["cost"] is None else ""),
                        "formula": ""},
        })
    return targets


def activity_doc(family, tier, spec, pool):
    """One activity: a button that posts the rule and spends what it costs.

    `pool` is where the activity's *own* limit lives -- "itemUses" when the item
    carries nothing else, "activityUses" when it has to carry its own counter.
    Charges always come from the item, so they are always "itemUses".
    """
    aid = doc_id(f"activity|{family}|{spec['name']}", tier)
    scaling = spec["scaling_max"]
    own_pool = spec["max"] and pool == "activityUses"
    doc = {
        "_id": aid,
        "type": spec["kind"],
        "name": spec["name"],
        "sort": 0,
        "activation": {"type": spec["activation"], "value": None,
                       "condition": spec["condition"], "override": False},
        "consumption": {
            "scaling": {"allowed": bool(scaling), "max": scaling or ""},
            "spellSlot": False,
            "targets": consumption_targets(spec, pool),
        },
        "description": {"chatFlavor": ""},
        # CastActivityData deletes `effects` from the schema, so do not emit it.
        **({} if spec["kind"] == "cast" else {"effects": []}),
        **template_fields(spec),
        "uses": (uses_data(spec) if own_pool
                 else {"spent": 0, "max": "", "recovery": []}),
        **({"roll": {"formula": "", "name": "", "prompt": False,
                     "visible": False}} if spec["kind"] == "utility" else {}),
        **spec["payload"],
    }
    if spec["range_ft"]:
        doc["range"] = {"value": spec["range_ft"], "units": "ft",
                        "special": "", "override": True}
    return aid, doc


EMPTY_USES = {"spent": 0, "max": "", "recovery": []}


def charge_uses(family, tier):
    """The item's bank of charges, if this tier has one."""
    spec = CHARGES.get((family, tier))
    if not spec:
        return None
    maximum, formula, period = spec
    return {"spent": 0, "max": str(maximum),
            "recovery": [{"period": period, "type": "formula",
                          "formula": formula}]}


def activities(family, tier):
    """-> (activities map, the item's own uses).

    `system.uses` is the one pool the inventory row shows, so it goes to
    whichever pool the item most wants on display: a bank of charges if the
    tier has one, otherwise a lone ability's uses. Anything else carries its own
    counter, because one `spent` cannot track two independent things.
    """
    specs = ACTIVITIES.get((family, tier), [])
    charges = charge_uses(family, tier)
    if not specs:
        return {}, charges or EMPTY_USES
    if charges:
        # The charges are the item's uses, so every per-rest limit alongside
        # them has to live on its own activity.
        pool = "activityUses"
        item_uses = charges
    else:
        pooled = [spec for spec in specs if spec["max"]]
        pool = "itemUses" if len(pooled) == 1 else "activityUses"
        item_uses = (uses_data(pooled[0]) if pooled and pool == "itemUses"
                     else EMPTY_USES)
    docs = dict(activity_doc(family, tier, spec, pool) for spec in specs)
    return docs, item_uses


# Per-family item shape. "effects" maps a tier to its Active Effect changes;
# a tier absent from it gets no effect. Tiers that restate an earlier tier's
# numbers ("previous tier applies") repeat the changes, because only one tier
# of a given cyberware can be attuned at a time.
CONFIG = {
    # ---- batch 1: passive implants, no attack and no charge pool ----------
    "Auto-Injector": {"batch": 1, "icon": "auto_injector"},
    "Bone Lacing": {"batch": 1, "icon": "bone_lacing", "effects": {
        1: ability_bonus("con", 2) + [
            formula("system.attributes.hp.bonuses.level", 1)],
        3: ability_bonus("con", 4) + [
            formula("system.attributes.hp.bonuses.level", 2)],
    }},
    "Chameleon Skin": {"batch": 1, "icon": "chameleon_skin"},
    "Dermal Barrier": {"batch": 1, "icon": "dermal_barrier"},
    "Elastic Joints": {"batch": 1, "icon": "elastic_joints"},
    "Encephalon": {"batch": 1, "icon": "encephalon", "effects": {
        1: ability_bonus("int", 2),
        3: ability_bonus("int", 4),
    }},
    "Immune System Booster": {"batch": 1, "icon": "immune_system_booster",
                              "effects": {1: immunity("poisoned", "diseased")}},
    # Flight is spent, not owned: 4 hours of capability recharging 2 hours per 12
    # idle, which no recovery period expresses. So the speed ships switched off.
    "Jet Boosters": {"batch": 1, "icon": "jet_boosters", "effects": {
        # Hover rides inside the same switch, because it does nothing without a
        # flying speed and the wiki grants it for while you are flying.
        2: [suspended("Jets Firing", fly_walk())],
        3: [suspended("Jets Firing", fly_walk() + hover())],
    }},
    "Laser Designator": {"batch": 1, "icon": "laser_designator"},
    "Limbic Regulator": {"batch": 1, "icon": "limbic_regulator", "effects": {
        1: ability_bonus("wis", 2),
        3: ability_bonus("wis", 4) + immunity("charmed", "frightened"),
    }},
    "Muscle Reinforcement": {"batch": 1, "icon": "muscle_reinforcement",
                             "effects": {1: ability_bonus("str", 2),
                                         3: ability_bonus("str", 4)}},
    "Neural Burst": {"batch": 1, "icon": "neural_burst"},
    "Platelet Factory": {"batch": 1, "icon": "platelet_factory"},
    "Sensory Enhancement": {"batch": 1, "icon": "sensory_enhancement", "effects": {
        1: darkvision(90, 120),
        2: darkvision(90, 120),
        3: darkvision(90, 120) + sense("blindsight", 120),
        4: darkvision(90, 120) + sense("blindsight", 120) + sense("truesight", 120),
    }},
    "Smartgun Augment": {"batch": 1, "icon": "smartgun_augment"},
    "Subdermal Plating": {"batch": 1, "icon": "subdermal_plating", "effects": {
        t: [formula("system.attributes.ac.bonus", 1)]
           + save_bonus(("str", "dex", "con"), 1)
        for t in (1, 2, 3)
    }},
    "Suprathyroid": {"batch": 1, "icon": "suprathyroid", "effects": {
        4: [c for a in ("str", "dex", "con") for c in (
            {"key": f"system.abilities.{a}.value", "mode": 2, "value": "2",
             "priority": 20},
            {"key": f"system.abilities.{a}.max", "mode": 5, "value": "22",
             "priority": 30})],
    }},
    "Tailored Pheromones": {"batch": 1, "icon": "tailored_pheromones",
                            "effects": {1: ability_bonus("cha", 2),
                                        3: ability_bonus("cha", 4)}},
    "Wired Reflexes": {"batch": 1, "icon": "wired_reflexes", "effects": {
        1: ability_bonus("dex", 2),
        3: ability_bonus("dex", 4),
    }},

    # ---- batch 2: anything that makes an attack --------------------------
    # The arms are a natural weapon: the attack is an unarmed strike, so its
    # damage is the strike's own 1 plus the cyberarms' 1d4, and the tier 2+
    # bonus to attack and damage is a real magicalBonus.
    "Cyberarms": {"batch": 2, "icon": "cyberarm", "weapon": {
        "tiers": (1, 2, 3, 4), "category": "natural", "properties": (),
        "damage": (1, 4, "bludgeoning", "1"),
        "magical": {2: 1, 3: 2, 4: 3},
    }},
    "Cyberclaws": {"batch": 2, "icon": "cyberclaws", "weapon": {
        "tiers": (1, 2, 3, 4), "category": "simpleM",
        "properties": ("fin", "lgt", "sil"),
        "damage": (1, 8, "slashing", ""),
        "magical": {2: 1, 3: 2, 4: 3},
    }, "effects": {t: climb(20) for t in (1, 2, 3, 4)}},
    # Walking speed is a NumberField, so +10 adds cleanly. The tier 3 climbing
    # speed equals the walking speed and has to be set by hand, as above. From
    # tier 2 the legs themselves are a natural weapon.
    "Hydraulic Jacks": {"batch": 2, "icon": "hydraulic_jacks", "weapon": {
        "tiers": (2, 3), "category": "natural", "properties": ("fin",),
        "damage": (1, 6, "bludgeoning", ""),
    }, "effects": {
        # Tier 3 also climbs at its walking speed, which by then includes the
        # +10 this same item grants -- see climb_walk() on the ordering.
        t: ([{"key": "system.attributes.movement.walk", "mode": 2,
              "value": "10", "priority": 20}]
            + (climb_walk() if t == 3 else []))
        for t in (1, 2, 3)
    }},
    "Integrated Grapple Gun": {"batch": 2, "icon": "integrated_grapple_gun"},

    # ---- batch 3: an explicit charge pool to track -----------------------
    "EMP Projector": {"batch": 3, "icon": "emp_projector"},
    "Hologram Projector": {"batch": 3, "icon": "hologram_projector"},
    "Internal Battery": {"batch": 3, "icon": "internal_battery"},
    "Warp Cortex": {"batch": 3, "icon": "warp_cortex"},
}


# ---------------------------------------------------------------- documents

def folder_id(tier):
    return doc_id("folder|tier", tier)


def folder_doc(tier):
    fid = folder_id(tier)
    return {
        "name": f"Tier {tier}",
        "sorting": "a",
        "folder": None,
        "type": "Item",
        "_id": fid,
        "description": "",
        # Foundry orders folders by sort before name, so space them out rather
        # than relying on "Tier 10" never existing.
        "sort": tier * 100000,
        "color": None,
        "flags": {},
        "_stats": {"compendiumSource": None, "duplicateSource": None,
                   "coreVersion": "12.343", "systemId": "dnd5e",
                   "systemVersion": "4.4.4", "createdTime": None,
                   "modifiedTime": None, "lastModifiedBy": None},
        "_key": f"!folders!{fid}",
    }


def effect_doc(item_id, seed, name, img, changes, disabled=False):
    eid = doc_id(seed + "|effect", 0)
    return {
        "_id": eid,
        "name": name,
        "img": img,
        "type": "base",
        "changes": changes,
        "disabled": disabled,
        "duration": {"startTime": None, "seconds": None, "combat": None,
                     "rounds": None, "turns": None, "startRound": None,
                     "startTurn": None},
        "description": "",
        "origin": None,
        "tint": "#ffffff",
        "transfer": True,
        "statuses": [],
        "sort": 0,
        "flags": {},
        "_stats": {"coreVersion": "12.343", "systemId": "dnd5e",
                   "systemVersion": "4.4.4", "createdTime": None,
                   "modifiedTime": None, "lastModifiedBy": None,
                   "compendiumSource": None, "duplicateSource": None},
        "_key": f"!items.effects!{item_id}.{eid}",
    }


def effect_docs(item_id, name, img, changes):
    """One effect for the always-on changes, plus one per suspended group.

    Keeping them apart matters on the sheet: a single effect carrying both would
    force the player to switch off the passive half to switch off the spent half.
    """
    if not changes:
        return []
    always = [c for c in changes if not isinstance(c, suspended)]
    groups = [c for c in changes if isinstance(c, suspended)]
    docs = []
    if always:
        docs.append(effect_doc(item_id, name, name, img, always))
    for g in groups:
        docs.append(effect_doc(item_id, f"{name}|{g.name}", g.name, img,
                               g.changes, disabled=True))
    return docs


def item_system(family, page, tier, cfg, acts, item_uses):
    """The system data, which differs by item type.

    Most cyberware is `equipment`, a trinket that occupies an attunement slot.
    A family the wiki describes as a weapon in its own right -- Cyberclaws, and
    the limbs that become natural weapons -- is a `weapon` instead, so that the
    attack activity rolls the item's own damage, proficiency applies, and a
    magical bonus to attack and damage is `system.magicalBonus` rather than a
    hand-written formula.
    """
    desc = description(family, page, tier)
    check_charges(family, tier, desc)
    shared = {
        "description": {"value": desc, "chat": ""},
        "source": {"custom": "Cyberware", "book": "", "page": "",
                   "license": "", "revision": 1, "rules": "2014"},
        "quantity": 1,
        "weight": {"value": 0, "units": "lb"},
        "price": {"value": page["cost"][tier], "denomination": "cp"},
        "rarity": "common",
        "identified": True,
        # Installing cyberware takes an attunement slot -- see the wiki's
        # "Installing Cyberware".
        "attunement": "required",
        "attuned": False,
        "equipped": True,
        "hp": {"value": 0, "max": 0, "dt": None, "conditions": ""},
        "speed": {"value": None, "conditions": ""},
        "strength": None,
        "activities": acts,
        "uses": item_uses,
        "crewed": False,
        "cover": None,
        "unidentified": {"description": ""},
    }

    weapon = cfg.get("weapon")
    if not weapon or tier not in weapon["tiers"]:
        return {
            **shared,
            "type": {"value": "trinket", "baseItem": ""},
            "armor": {"value": None, "dex": None, "magicalBonus": None},
            "proficient": None,
            "properties": [],
        }

    number, denomination, damage_type, bonus = weapon["damage"]
    magical = weapon.get("magical", {}).get(tier)
    return {
        **shared,
        "type": {"value": weapon["category"], "baseItem": ""},
        # A magical weapon needs the property as well as the bonus: dnd5e only
        # applies `magicalBonus` when "mgc" is set and the item is attuned.
        "properties": sorted(set(weapon["properties"]) | ({"mgc"} if magical else set())),
        "proficient": 1,
        "damage": {
            "base": dmg(number, denomination, damage_type, bonus),
            "versatile": dmg(None, None, "", ""),
        },
        "magicalBonus": magical,
        "mastery": "",
        "ammunition": {"type": ""},
        "armor": {"value": None},
        "range": {"value": None, "long": None, "reach": None, "units": ""},
    }


def check_charges(family, tier, text):
    """Fail if the charge pool disagrees with the rules the item will print.

    CHARGES is hand-written, unlike the description, so nothing otherwise stops
    the wiki saying 12 charges while `system.uses.max` quietly stays at 20 --
    exactly the drift carry() exists to prevent in prose. Checked against the
    rendered description rather than the raw page, so a COMPOSED entry that
    restates a pool (Internal Battery tier 3) is checked too.
    """
    spec = CHARGES.get((family, tier))
    if not spec:
        return
    maximum, formula, _ = spec
    # "this cyberware has 10 charges", "your cyberarms have 5 charges"
    said = re.search(r"(?:has|have) (\d+) charges", text)
    if said and int(said.group(1)) != maximum:
        raise SystemExit(
            f"{family} tier {tier} says {said.group(1)} charges but CHARGES "
            f"has {maximum}. The wiki changed -- update CHARGES.")
    # "regain 1d8+2 charges", "regains 2d4 + 2 charges daily at dawn",
    # "regain 1d4 + 1 expended charges"
    rolled = re.search(r"regains? (\d+d\d+\s*\+\s*\d+)(?: expended)? charges",
                       text)
    if rolled and rolled.group(1).replace(" ", "") != formula.replace(" ", ""):
        raise SystemExit(
            f"{family} tier {tier} recovers {rolled.group(1)!r} but CHARGES "
            f"has {formula!r}. The wiki changed -- update CHARGES.")
    for spec_name in (a["name"] for a in ACTIVITIES.get((family, tier), [])):
        spell = spec_name.removeprefix("Cast ").removeprefix("Mimic ")
        if spell != spec_name and spell.lower() not in text.lower():
            raise SystemExit(
                f"{family} tier {tier} has an activity for {spell!r}, which the "
                f"rules no longer mention. The wiki changed -- update "
                f"ACTIVITIES.")


def build(family, page, tier, cfg):
    name = f"{page['name']} (Tier {tier})"
    item_id = doc_id(family, tier)
    img = f"{ICONS}/{cfg['icon']}.png"
    changes = cfg.get("effects", {}).get(tier)
    acts, item_uses = activities(family, tier)

    return {
        "name": name,
        "type": ("weapon" if tier in cfg.get("weapon", {}).get("tiers", ())
                 else "equipment"),
        "img": img,
        "folder": folder_id(tier),
        "sort": 0,
        "_id": item_id,
        "effects": effect_docs(item_id, name, img, changes),
        "system": item_system(family, page, tier, cfg, acts, item_uses),
        "ownership": {"default": 0},
        "flags": {},
        "_stats": {"systemId": "dnd5e", "systemVersion": "4.4.4",
                   "coreVersion": "12.343", "createdTime": None,
                   "modifiedTime": None, "lastModifiedBy": None,
                   "compendiumSource": None, "duplicateSource": None},
        "_key": f"!items!{item_id}",
    }


def filename(name, item_id):
    # `fvtt package unpack` names files <Document_Name>_<id>.json, replacing each
    # non-alphanumeric character with a single underscore and collapsing nothing.
    # Match it exactly, or the next unpack renames every file in the pack.
    slug = re.sub(r"[^A-Za-z0-9]", "_", name)
    return f"{slug}_{item_id}.json"


def main():
    want = sys.argv[1] if len(sys.argv) > 1 else "all"
    written = []
    for path in sorted(WIKI.glob("*.md")):
        if path.name == "index.md":
            continue
        page = parse(path)
        family = page["name"]
        cfg = CONFIG.get(family)
        if cfg is None:
            print(f"!! no config for {family}")
            continue
        if want != "all" and str(cfg["batch"]) != want:
            continue
        for tier in sorted(page["tiers"]):
            if tier not in page["cost"]:
                print(f"!! {family} tier {tier} has no cost in the wiki")
                continue
            doc = build(family, page, tier, cfg)
            out = OUT / filename(doc["name"], doc["_id"])
            out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
            written.append((doc["name"], out.name, len(doc["effects"])))
    # Written on every run, not per batch: a batch's items are useless without
    # the folder they claim to be in.
    for tier in TIERS:
        doc = folder_doc(tier)
        out = OUT / filename(doc["name"], doc["_id"])
        out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")

    for name, fn, n in written:
        print(f"{name:36} effects={n}  {fn}")
    print(f"\n{len(written)} items written")


if __name__ == "__main__":
    main()
