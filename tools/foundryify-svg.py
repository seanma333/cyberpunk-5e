#!/usr/bin/env python3
"""
Rewrite a game-icons.net SVG as a Foundry status icon.

The condition art is downloaded from game-icons.net, which serves a shape that
does not behave as a Foundry icon:

  * the glyph is `fill="#000000"`, which is invisible on the token HUD and on
    dnd5e's dark sheets. The system paints its status icons through a CSS
    variable, `--icon-fill`, which it sets per context -- gold on an item card,
    dark on a light sheet, light on a dark one -- so the fill has to be
    `var(--icon-fill, #fff)` for any of that to reach the icon. White is the
    fallback, which is what the token HUD wants anyway.
  * the root carries `style="height: 512px; width: 512px;"` and *no* width or
    height attributes. An SVG with no intrinsic size is at the mercy of
    whatever loads it, and a hard 512px in CSS is the wrong answer at the ~24px
    a status badge actually draws at. dnd5e's own icons set the attributes and
    leave the style alone.
  * the glyph sits in a `<g class="" transform="translate(0,0)" style="">`
    wrapper that does nothing.

So: same path data, Foundry's packaging. Any <metadata> already in the file is
kept -- it records where the file came from, which is not ours to drop.

    python3 tools/foundryify-svg.py assets/condition_icons/svg/*.svg

Already-converted files are reported as skipped, so re-running is safe and the
command can be pointed at a whole folder after adding one icon.
"""
import re
import sys
from pathlib import Path

CANONICAL_FILL = 'style="fill: var(--icon-fill, #fff);"'


def path_id(stem):
    """dnd5e names the glyph path; follow that, so the file reads the same."""
    return "".join(word.capitalize() for word in re.split(r"[-_]", stem)
                   if not word.isdigit()) or "Icon"


def transform_attr(transform):
    return f' transform="{transform}"' if transform else ""


def already_foundry(text):
    return (text.lstrip().startswith("<?xml")
            and re.search(r"<svg[^>]*\swidth=", text)
            and "--icon-fill" in text
            and "<g " not in text)


def convert(text, stem):
    view_box = re.search(r'viewBox="([^"]+)"', text)
    if not view_box:
        raise SystemExit(f"{stem}: no viewBox, so there is no way to size it")

    # Path data is copied verbatim -- this rewrites the wrapper, never the art.
    # A transform on the path is art too: bolstered.svg is the weakened arrow
    # flipped, and rebuilding it from `d` alone would quietly turn it back over.
    tags = re.findall(r"<path\b[^>]*?/?>", text, re.S)
    paths = []
    for tag in tags:
        d = re.search(r'\bd="([^"]+)"', tag)
        transform = re.search(r'\btransform="([^"]+)"', tag)
        if d:
            paths.append((d.group(1), transform.group(1) if transform else None))
    if not paths:
        raise SystemExit(f"{stem}: no <path d=...> to carry over")

    metadata = re.search(r"<metadata>.*</metadata>", text, re.S)
    # The c2pa namespace is only meaningful while its metadata is there.
    namespace = ' xmlns:c2pa="http://c2pa.org/manifest"' if metadata and "c2pa" in metadata.group(0) else ""

    name = path_id(stem)
    glyphs = "".join(
        f'<path id="{name}{"" if len(paths) == 1 else n + 1}"'
        f'{transform_attr(transform)} d="{d}" {CANONICAL_FILL}/>'
        for n, (d, transform) in enumerate(paths))

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg width="512" height="512" version="1.1" viewBox="{view_box.group(1)}"'
        f' xmlns="http://www.w3.org/2000/svg"{namespace}>'
        f'{glyphs}'
        f'{metadata.group(0) if metadata else ""}'
        '</svg>\n'
    )


def main():
    files = [Path(a) for a in sys.argv[1:]]
    if not files:
        raise SystemExit(__doc__.strip().splitlines()[-3].strip())

    converted = skipped = 0
    for path in sorted(files):
        text = path.read_text(encoding="utf-8")
        if already_foundry(text):
            print(f"  skip   {path.name}")
            skipped += 1
            continue
        before = len(text)
        path.write_text(convert(text, path.stem), encoding="utf-8")
        print(f"  wrote  {path.name:24} {before} -> {len(path.read_text())} bytes")
        converted += 1
    print(f"\n{converted} converted, {skipped} already in Foundry's shape")


if __name__ == "__main__":
    main()
