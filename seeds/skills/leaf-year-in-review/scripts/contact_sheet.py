"""Contact sheet of every picture the card could show, numbered, for the Agent to look at.

    python scripts/contact_sheet.py story.json sheet.png

The probe only offers pictures whose prompt is readable and impersonal, but a prompt can lie.
Open the sheet and look at every picture, then set in story.json:
  - "ribbon": the four numbered entries you keep (big scenes only), in reading order;
  - "backdrop": the B-entry you keep, or null for Cozy's own backdrop;
  - "avatars": false if any A-entry (the Agents' avatars) is not safe to share.
"""
import json
import pathlib
import sys

import render as R


def main():
    story_path, out = sys.argv[1], pathlib.Path(sys.argv[2])
    story = json.load(open(story_path, encoding="utf-8"))
    cells = [(str(i), m["asset"], m.get("date", "")[5:]) for i, m in enumerate(story.get("mosaic") or [])]
    cells += [(f"B{i}", m["asset"], m.get("date", "")[5:]) for i, m in enumerate(story.get("backdrops") or [])]
    avatars = [(story.get("agent") or {}).get("avatar")]
    for c in story.get("charts") or []:
        avatars += [r.get("avatar") for r in c.get("rows") or []]
    seen = []
    for a in avatars:
        if a and a not in seen:
            seen.append(a)
    cells += [(f"A{i}", a, "") for i, a in enumerate(seen)]
    if not cells:
        print(json.dumps({"sheet": None, "pictures": 0}))
        return
    tiles = []
    for label, asset, date in cells:
        src = R.data_uri(asset, 360, square=False)
        img = f'<img src="{src}"/>' if src else '<div class="miss">unreadable</div>'
        tiles.append(f'<figure>{img}<figcaption>{R.esc(label)} <span>{R.esc(date)}</span></figcaption></figure>')
    cols, w = 6, 1080
    rows = (len(cells) + cols - 1) // cols
    height = 24 + rows * 172
    page = f"""<!doctype html><html><head><meta charset="utf-8"><style>
*{{box-sizing:border-box;margin:0}} body{{background:#15161b;width:{w}px;height:{height}px;padding:12px;
font-family:system-ui,sans-serif;display:grid;grid-template-columns:repeat({cols},1fr);gap:8px;align-content:start}}
figure{{position:relative;height:164px;border-radius:8px;overflow:hidden;background:#262830}}
img{{width:100%;height:100%;object-fit:contain}} .miss{{color:#a2a3a9;padding:60px 0;text-align:center}}
figcaption{{position:absolute;left:6px;top:6px;padding:2px 6px;border-radius:6px;background:rgb(0 0 0 / .65);
color:#ffd75e;font-weight:700;font-size:14px}} figcaption span{{color:#d0d1d6;font-weight:400}}
</style></head><body>{"".join(tiles)}</body></html>"""
    R.capture(page, out, width=w, height=height, fit=False)
    print(json.dumps({"sheet": str(out), "pictures": len(story.get("mosaic") or []),
                      "backdrops": len(story.get("backdrops") or []), "avatars": len(seen)}))


if __name__ == "__main__":
    main()
