"""Render a recap banner.html to PNG (1600x900) next to it.

    python -X utf8 scripts/invoice-recap/render.py out/2026-11/banner.html

Uses Playwright with the system Edge, so no browser download is needed.
"""
import pathlib
import sys

from playwright.sync_api import sync_playwright

html = pathlib.Path(sys.argv[1]).resolve()
png = html.with_name('banner.png')
with sync_playwright() as p:
    browser = p.chromium.launch(channel='msedge')
    page = browser.new_page(viewport={'width': 1600, 'height': 900})
    page.goto(html.as_uri())
    page.wait_for_load_state('networkidle')
    page.evaluate('document.fonts.ready')
    page.screenshot(path=str(png))
    browser.close()
print(png)
