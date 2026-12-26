#!/usr/bin/env python3
"""Builds icons/sprite.svg: one <symbol id="name"> per Lucide icon the app uses.

The names come from the code itself: ICON_RULES and FALLBACK in ui.js, data-icon="name" in index.html and the
scripts, and ico('name') / speakBtn(..., 'name') calls. Run it after adding an icon name anywhere:

    npm pack lucide-static && tar xzf lucide-static-*.tgz        # once, anywhere outside the repo
    python3 tools/icons.py path/to/package/icons

Lucide is ISC licensed (vendor/LUCIDE-LICENSE.txt). Browse the icons at https://lucide.dev/icons.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ['ui.js', 'app.js', 'photos.js', 'trips.js', 'index.html']
PATTERNS = [
    re.compile(r"\[/.+?/[a-z]*, '([a-z0-9-]+)'\]"),        # ICON_RULES entries
    re.compile(r"FALLBACK = '([a-z0-9-]+)'"),
    re.compile(r"""data-icon=["']([a-z0-9-]+)["']"""),
    re.compile(r"""dataset\.icon = '([a-z0-9-]+)'"""),
    re.compile(r"""\bico\('([a-z0-9-]+)'"""),
    re.compile(r"""\bicon: '([a-z0-9-]+)'"""),
]


def names():
    found = set()
    for f in SRC:
        text = (ROOT / f).read_text(encoding='utf-8')
        for p in PATTERNS:
            found.update(p.findall(text))
    found.difference_update({'none', 'name'})  # 'name' is the placeholder in comments
    return sorted(found)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    lib = pathlib.Path(sys.argv[1])
    out, missing = [], []
    for n in names():
        f = lib / (n + '.svg')
        if not f.exists():
            missing.append(n)
            continue
        body = re.search(r'<svg[^>]*>(.*)</svg>', f.read_text(encoding='utf-8'), re.S).group(1)
        body = re.sub(r'\s*\n\s*', '', body)
        out.append('<symbol id="%s" viewBox="0 0 24 24">%s</symbol>' % (n, body))
    if missing:
        sys.exit('Not in Lucide: ' + ', '.join(missing))
    sprite = ('<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" '
              'stroke-linecap="round" stroke-linejoin="round">\n<!-- Lucide icons (ISC). Made by tools/icons.py; do not edit. -->\n'
              + '\n'.join(out) + '\n</svg>\n')
    (ROOT / 'icons' / 'sprite.svg').write_text(sprite, encoding='utf-8')
    print('icons/sprite.svg: %d icons' % len(out))


if __name__ == '__main__':
    main()
