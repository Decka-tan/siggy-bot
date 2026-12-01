"""Render a recap banner.html to PNG (1600x900) next to it.

    python -X utf8 scripts/invoice-recap/render.py out/2026-11/banner.html

Uses the system Edge on a laptop (no browser download). On the VPS it runs in
the Playwright image with RECAP_BROWSER_CHANNEL= (empty = bundled Chromium).
"""
import os
import pathlib
import sys

from playwright.sync_api import sync_playwright

html = pathlib.Path(sys.argv[1]).resolve()
png = html.with_name('banner.png')
channel = os.environ.get('RECAP_BROWSER_CHANNEL', 'msedge') or None
with sync_playwright() as p:
    browser = p.chromium.launch(channel=channel)
    page = browser.new_page(viewport={'width': 1600, 'height': 900})
    page.goto(html.as_uri())
    page.wait_for_load_state('networkidle')
    page.evaluate('document.fonts.ready')
    page.screenshot(path=str(png))
    browser.close()
print(png)
