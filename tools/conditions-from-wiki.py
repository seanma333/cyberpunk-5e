#!/usr/bin/env python3
"""
Build the rules compendium from the wiki's Conditions page.

dnd5e hangs a rule reference off each condition: a UUID pointing at a journal
page, which is what draws the dotted underline on a character sheet and fills
the tooltip. Burning is native to dnd5e, so until now it carried dnd5e's
reference -- and that points into `content24`, the 2024 PHB appendix, on a
world running legacy rules, describing a burning condition this ruleset
replaces outright (1d4 and an action to put out, against three levels and a
damage table). Irradiated had no reference at all.

So the two conditions the wiki actually defines get pages of their own here,
transcribed from `System Updates/Conditions.md` rather than retyped, because
the wiki is the authority and a page copied by hand drifts from it.

    python3 tools/conditions-from-wiki.py
    npm run pack cyberpunk-rules     # Foundry must be closed

Burning and irradiated are the only conditions this module adds, which is the
other half of the same decision: Confused, Disarmed, Hexed, Slashed and
Weakened were conditions until v1.2.3 and are plain markers now. A condition
advertises a rule -- dnd5e draws it with a dotted underline linking to a page --
and those five had none to link to. Inventing rules for them here would have
made this file an authority it is not.
"""
import hashlib
import html
import json
import re
from pathlib import Path

WIKI = Path("/Users/seanma/code-repos/cyberpunk-dnd5e-wiki/content/System Updates/Conditions.md")
OUT = Path(__file__).resolve().parent.parent / "src" / "packs" / "cyberpunk-rules"
MODULE = "cyberpunk-5e"
PACK = "cyberpunk-rules"
ENTRY_NAME = "Conditions"

# Only these become pages; a heading the wiki adds later is reported, not
# silently shipped, because its reference would have to be wired up by hand.
PAGES = ("Burning", "Irradiated")


def doc_id(seed):
    """A stable 16-character Foundry id, so re-running never renames a page."""
    digest = hashlib.sha256(f"{MODULE}|{PACK}|{seed}".encode()).hexdigest()
    alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    number = int(digest, 16)
    out = []
    for _ in range(16):
        number, index = divmod(number, len(alphabet))
        out.append(alphabet[index])
    return "".join(out)


def inline(text):
    """Markdown spans to HTML, for the small set the conditions page uses."""
    text = html.escape(text, quote=False)
    # [[Page|label]] and [[Page#Anchor|label]] -> the label alone. These point
    # at wiki pages that have no journal here, so a dead link would be worse.
    text = re.sub(r"\[\[[^\]|]+\|([^\]]+)\]\]", r"\1", text)
    text = re.sub(r"\[\[([^\]]+)\]\]", r"\1", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"\*([^*]+)\*", r"<em>\1</em>", text)
    return text


def table(rows):
    head, *body = [r for r in rows if not re.fullmatch(r"\|[\s:|-]+\|", r.strip())]
    def cells(row, tag):
        parts = [c.strip() for c in row.strip().strip("|").split("|")]
        return "".join(f"<{tag}>{inline(c)}</{tag}>" for c in parts)
    return ("<table><thead><tr>" + cells(head, "th") + "</tr></thead><tbody>"
            + "".join("<tr>" + cells(r, "td") + "</tr>" for r in body)
            + "</tbody></table>")


def to_html(lines):
    out, buffer, kind = [], [], None

    def flush():
        nonlocal buffer, kind
        if not buffer:
            return
        if kind == "table":
            out.append(table(buffer))
        elif kind == "list":
            out.append("<ul>" + "".join(
                f"<li>{inline(l.lstrip('- ').strip())}</li>" for l in buffer) + "</ul>")
        else:
            out.append(f"<p>{inline(' '.join(l.strip() for l in buffer))}</p>")
        buffer, kind = [], None

    for line in lines:
        stripped = line.strip()
        if not stripped:
            flush()
        elif stripped.startswith("### "):
            flush()
            out.append(f"<h3>{inline(stripped[4:])}</h3>")
        elif stripped.startswith("|"):
            if kind != "table":
                flush()
            kind = "table"
            buffer.append(line)
        elif stripped.startswith("- "):
            if kind != "list":
                flush()
            kind = "list"
            buffer.append(line)
        else:
            if kind not in (None, "paragraph"):
                flush()
            kind = "paragraph"
            buffer.append(line)
    flush()
    return "".join(out)


def stats():
    return {"systemId": "dnd5e", "systemVersion": "4.4.4", "coreVersion": "12.343",
            "createdTime": 0, "modifiedTime": 0, "lastModifiedBy": None}


def main():
    text = WIKI.read_text(encoding="utf-8")
    text = re.sub(r"\A---\n.*?\n---\n", "", text, flags=re.S)

    sections, current = {}, None
    for line in text.splitlines():
        if line.startswith("## "):
            current = line[3:].strip()
            sections[current] = []
        elif current:
            sections[current].append(line)

    missing = [p for p in PAGES if p not in sections]
    if missing:
        raise SystemExit(f"the wiki no longer defines: {', '.join(missing)}")
    extra = [s for s in sections if s not in PAGES]
    if extra:
        raise SystemExit(
            f"the wiki defines conditions this tool does not ship: {', '.join(extra)}. "
            "Add them to PAGES and wire their reference into scripts/simple_conditions.js.")

    entry_id = doc_id("entry|conditions")
    pages = []
    for n, name in enumerate(PAGES):
        pid = doc_id(f"page|{name}")
        pages.append({
            # `rule`, not `text`. RuleJournalPageData is the only journal page
            # model in dnd5e that implements richTooltip(), and
            # _onHoverContentLink() bails when that returns nothing -- which
            # leaves the sheet's placeholder spinner turning forever. A plain
            # text page gets the dotted underline and never resolves.
            "_id": pid, "name": name, "type": "rule",
            "title": {"show": True, "level": 2},
            "image": {}, "video": {"controls": True, "volume": 0.5},
            "src": None,
            # An empty `tooltip` makes richTooltip() fall back to the page's own
            # text, which is what dnd5e's condition pages all do. `type` keys
            # into CONFIG.DND5E.ruleTypes and sets the tooltip's header.
            "system": {"tooltip": "", "type": "condition"},
            "text": {"format": 1, "content": to_html(sections[name]),
                     "markdown": None},
            "sort": (n + 1) * 100000, "ownership": {"default": -1},
            "flags": {}, "_stats": stats(),
            "_key": f"!journal.pages!{entry_id}.{pid}",
        })

    OUT.mkdir(parents=True, exist_ok=True)
    for stale in OUT.glob("*.json"):
        stale.unlink()

    entry = {
        "_id": entry_id, "name": ENTRY_NAME, "pages": pages, "folder": None,
        "sort": 0, "ownership": {"default": 0}, "flags": {}, "_stats": stats(),
        # Foundry adds this on its own; writing it here keeps a later unpack
        # from showing a one-line diff against what this tool produced.
        "categories": [],
        "_key": f"!journal!{entry_id}",
    }
    (OUT / f"{ENTRY_NAME}_{entry_id}.json").write_text(
        json.dumps(entry, indent=2) + "\n", encoding="utf-8")

    print(f"wrote {OUT}/{ENTRY_NAME}_{entry_id}.json")

    # The ids are a hash of the page name, so renaming a page silently points
    # the module's reference at a page that no longer exists -- and a dead
    # reference fails the way the native burning one did, quietly and in the
    # tooltip. Fail here instead.
    script = Path(__file__).resolve().parent.parent / "scripts" / "simple_conditions.js"
    text = script.read_text(encoding="utf-8")
    print("\nreferences:")
    stale = []
    for page in pages:
        uuid = (f"Compendium.{MODULE}.{PACK}.JournalEntry."
                f"{entry_id}.JournalEntryPage.{page['_id']}")
        wired = entry_id in text and page["_id"] in text
        print(f"  {page['name']:12} {uuid}  {'[wired]' if wired else '[NOT WIRED]'}")
        if not wired:
            stale.append(page["name"])
    if stale:
        raise SystemExit(
            f"\n{script.name} does not reference: {', '.join(stale)}. "
            "Update RULES / LEVELED there with the ids above.")


if __name__ == "__main__":
    main()
