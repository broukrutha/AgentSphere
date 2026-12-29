"""Optional Chromium smoke test. Run explicitly with an empty test database
and the production Next.js build on localhost:3000. See README for setup.
"""
import json
import os
import re
import threading
import time
import zipfile

import pytest
import uvicorn
from playwright.sync_api import expect, sync_playwright

import main


@pytest.fixture
def workspace_server(monkeypatch, fake_llm):
    if not os.getenv("TEST_DATABASE_URL"):
        pytest.skip("Set TEST_DATABASE_URL to an isolated test database")
    monkeypatch.setenv("DATABASE_URL", os.environ["TEST_DATABASE_URL"])
    requests = []

    def respond(system, user):
        requests.append(user)
        if "Orchestrator" in system:
            agent = "coder" if "Write code" in user else "strategist"
            return json.dumps({"execution_queue": [agent], "agent_tasks": {}, "reasoning": "test"})
        if "Coder specialist" in system:
            return """### admin/style.css
```css
body{color:red}
```
### shop/index.html
```html
<link href="./style.css" rel="stylesheet"><body>Shop</body>
```
### shop/style.css
```css
body{color:blue}
```"""
        return "Revision two." if "Second plan" in user else "First version."

    fake_llm(respond)
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=8000, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 15
        while not server.started and thread.is_alive() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert server.started, "Could not start the test backend on port 8000"
        yield requests
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def test_workspace_flow(workspace_server):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page(reduced_motion="reduce", viewport={"width": 1440, "height": 900})
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_default_timeout(15_000)

        def button(label):
            return page.get_by_role("button", name=label, exact=True)

        def run(prompt):
            page.locator("#prompt").fill(prompt)
            button("Run").click()

        def attach(name, contents):
            page.get_by_label("Attach files").set_input_files({
                "name": name, "mimeType": "text/plain", "buffer": contents,
            })

        page.goto("http://localhost:3000/")
        page.get_by_text("Groq and Gemini are ready").wait_for()
        expect(page.locator("main")).to_have_count(1)
        attach("large.txt", b"x" * 300_001)
        button("Choose fewer files").click()
        button("Remove large.txt").click()
        page.keyboard.press("Escape")
        attach("notes.txt", b"selected input")
        attach(".env", b"private input")
        page.get_by_text("1/2 files").click()
        expect(page.get_by_label("Include .env")).not_to_be_checked()
        page.keyboard.press("Escape")

        run("First plan")
        button("Next prompt").click()
        assert "selected input" in workspace_server[-1]
        assert all("private input" not in text for text in workspace_server)
        button("Only Strategist").click()
        run("Second plan")
        button("Next prompt").wait_for()
        assert workspace_server[-1].count("First version.") == 1
        page.reload()
        button("Next prompt").wait_for()
        button("Result history").click()
        page.get_by_role("listitem").get_by_text("First plan", exact=True).click()
        page.get_by_text("Changed", exact=True).wait_for()
        page.locator("summary").click()
        page.set_viewport_size({"width": 390, "height": 844})
        history = page.get_by_role("dialog", name="Result history")
        expect(history).to_contain_text("Revision two.")
        expect(history).to_contain_text("First version.")
        assert history.evaluate("el => el.scrollWidth <= el.clientWidth")
        history.get_by_role("button", name="Export").click()
        with page.expect_download() as download:
            button("Download ZIP (1)").click()
        with zipfile.ZipFile(download.value.path()) as archive:
            assert b"First version." in archive.read("strategist.md")

        button("Open a copy").click()
        page.wait_for_url("**/workspace/**")
        page.get_by_text("First version.", exact=True).first.wait_for()
        page.locator(".head-workspace").click()
        button("New").click()
        page.get_by_label("Name", exact=True).fill("Fresh")
        button("Create workspace").click()
        page.get_by_text("Groq and Gemini are ready").wait_for()
        expect(page.locator(".file-count")).to_have_count(0)
        page.set_viewport_size({"width": 1440, "height": 900})
        run("Write code")
        approve = page.get_by_role("button", name=re.compile("Hold to allow"))
        expect(approve).to_have_attribute("aria-disabled", "false")
        approve.press("Enter")
        button("Open it").click()
        frame = page.get_by_role("dialog", name="Details").frame_locator("iframe")
        expect(frame.locator("body")).to_have_css("color", "rgb(0, 0, 255)")
        assert "First version." not in workspace_server[-1]
        assert not errors
        browser.close()
