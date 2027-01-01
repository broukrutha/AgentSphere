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
        button("Next prompt").wait_for()
        calls = len(workspace_server)
        button("Replay").click()
        button("Pause replay").click()
        page.get_by_role("heading", name="Execution plan").wait_for()
        button("Back to result").click()
        expect(page.get_by_role("region", name="Result", exact=True)).to_contain_text("First version.")
        button("Details").click()
        expect(page.get_by_role("tab", name="Live", exact=True)).to_have_attribute("aria-selected", "true")
        expect(page.get_by_role("region", name="Result", exact=True)).to_be_visible()
        button("Hide details").click()
        assert len(workspace_server) == calls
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
        changes = history.get_by_role("region", name="Changes in strategist.md")
        expect(changes).to_contain_text("Revision two.")
        expect(changes).to_contain_text("First version.")
        expect(history).to_contain_text("+1 added")
        expect(history).to_contain_text("−1 removed")
        button("Show both files").click()
        expect(history.get_by_role("region", name="Saved strategist.md")).to_contain_text("First version.")
        expect(history.get_by_role("region", name="Current strategist.md")).to_contain_text("Revision two.")
        button("Show changes").click()
        expect(changes).to_be_visible()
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
        expect(approve).to_be_enabled()
        expect(page.locator("main")).not_to_contain_text("specialist responsibility")
        expect(page.get_by_text("Write code", exact=True)).to_be_visible()
        approve.click()
        # A brief tap cannot authorize a step. Reviewing another step is read-only.
        button("Plan").click()
        expect(approve).to_have_count(0)
        button("Back to live").click()
        approve.press("Enter")
        button("Open").wait_for()
        page.set_viewport_size({"width": 320, "height": 620})
        picker = page.get_by_role("combobox", name="Run step")
        picker.select_option("0")
        expect(page.get_by_role("heading", name="Execution plan")).to_be_visible()
        button("Back to result").click()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.set_viewport_size({"width": 1440, "height": 900})
        button("Open").click()
        frame = page.get_by_role("dialog", name="Details").frame_locator("iframe")
        expect(frame.locator("body")).to_have_css("color", "rgb(0, 0, 255)")
        assert "First version." not in workspace_server[-1]
        assert not errors
        browser.close()


def test_mobile_navigation_and_drafts(workspace_server):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page(viewport={"width": 375, "height": 760}, color_scheme="dark", has_touch=True)
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_default_timeout(15_000)

        def button(label):
            return page.get_by_role("button", name=label, exact=True)

        page.goto("http://localhost:3000/")
        page.get_by_text("Groq and Gemini are ready").wait_for()
        button("Switch to light theme").tap()
        expect(button("Switch to dark theme")).to_be_visible()
        page.keyboard.press("Control+k")
        palette = page.get_by_role("combobox", name="Search pages, workspaces, agents and actions")
        expect(palette).to_be_focused()
        palette.fill("coder")
        palette.press("Enter")
        settings = page.get_by_role("dialog", name="Coder settings")
        expect(settings).to_be_visible()
        page.keyboard.press("Escape")
        expect(settings).not_to_be_visible()
        page.get_by_role("link", name="AgentSphere, current run").click()
        page.get_by_text("Groq and Gemini are ready").wait_for()
        expect(button("Switch to dark theme")).to_be_visible()
        button("Switch to dark theme").tap()
        button("Research").tap()
        prompt = page.locator("#prompt")
        expect(prompt).to_have_value(re.compile("Compare five"))
        expect(prompt).to_be_focused()
        prompt.fill("My own task")
        expect(button("Design")).not_to_be_visible()
        prompt.fill("")
        expect(button("Design")).to_be_visible()
        button("Menu").click()
        page.get_by_role("dialog", name="Navigation").get_by_role("link", name="Agents").click()
        search = page.get_by_role("searchbox", name="Search agents")
        search.fill("coder")
        expect(page.get_by_role("listitem")).to_have_count(1)
        button("Coder settings").click()
        instructions = page.get_by_label("Instructions")
        instructions.fill("New draft")
        page.keyboard.press("Escape")
        button("Coder unsaved settings").click()
        expect(instructions).to_have_value("New draft")
        page.keyboard.press("Escape")
        page.get_by_role("link", name="Try prompt with Coder").click()
        expect(prompt).to_have_value(re.compile("Build a countdown"))
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not workspace_server
        assert not errors
        browser.close()


def test_draft_recovery_and_file_review(workspace_server):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page(viewport={"width": 1280, "height": 840}, reduced_motion="reduce")
        page.set_default_timeout(12_000)
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))

        def button(label):
            return page.get_by_role("button", name=label, exact=True)

        def ready():
            page.get_by_text("Groq and Gemini are ready").wait_for()

        page.goto("http://localhost:3000/")
        ready()
        prompt = page.locator("#prompt")
        prompt.fill("A private planning draft")
        page.get_by_label("Attach files").set_input_files({
            "name": "notes.txt", "mimeType": "text/plain", "buffer": b"local contents only",
        })
        page.locator(".file-count").wait_for()
        session = page.evaluate("JSON.stringify(sessionStorage)")
        assert "A private planning draft" in session
        assert "local contents only" not in session and "notes.txt" not in session
        assert "A private planning draft" not in page.evaluate("JSON.stringify(localStorage)")
        page.get_by_role("link", name="Workspaces", exact=True).click()
        page.get_by_text("This tab only").wait_for()
        page.get_by_role("link", name="A private planning draft").click()
        ready()
        expect(prompt).to_have_value("A private planning draft")
        expect(button("Run")).to_be_disabled()
        button("Continue without files").click()
        expect(button("Run")).to_be_enabled()
        page.locator(".head-workspace").click()
        button("New").click()
        page.get_by_label("Name", exact=True).fill("Another workspace")
        button("Create workspace").click()
        ready()
        expect(prompt).to_have_value("")
        prompt.fill("The other draft")
        page.reload()
        ready()
        expect(prompt).to_have_value("The other draft")
        button("Discard draft").click()
        page.reload()
        ready()
        expect(prompt).to_have_value("")
        page.get_by_role("link", name="Workspaces", exact=True).click()
        page.get_by_role("link", name="A private planning draft").click()
        ready()
        assert not workspace_server
        expect(prompt).to_have_value("A private planning draft")
        button("Run").click()
        button("Next prompt").wait_for()
        assert "A private planning draft" not in page.evaluate("JSON.stringify(sessionStorage)")
        assert all("local contents only" not in request for request in workspace_server)

        button("Next prompt").click()
        button("Only Strategist").click()
        prompt.fill("Tighten the strategy")
        button("Back to run").click()
        button("Resume draft").click()
        expect(prompt).to_have_value("Tighten the strategy")
        calls = len(workspace_server)
        page.reload()
        ready()
        expect(prompt).to_have_value("Tighten the strategy")
        expect(button("Only Strategist")).to_have_attribute("aria-pressed", "true")
        assert len(workspace_server) == calls
        assert not errors
        browser.close()


def test_draft_survives_another_tabs_run(workspace_server):
    """Approval takes priority, but only the submitting tab consumes its draft."""
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        context = browser.new_context(reduced_motion="reduce")
        editor, other = context.new_page(), context.new_page()
        context.set_default_timeout(12_000)
        editor.goto("http://localhost:3000/")
        editor.get_by_text("Groq and Gemini are ready").wait_for()
        editor.locator("#prompt").fill("Keep this draft for later")
        other.goto("http://localhost:3000/")
        other.get_by_text("Groq and Gemini are ready").wait_for()
        expect(other.locator("#prompt")).to_have_value("")
        other.locator("#prompt").fill("Write code")
        other.get_by_role("button", name="Run", exact=True).click()
        approve = editor.get_by_role("button", name=re.compile("Hold to allow"))
        expect(approve).to_be_enabled()
        approve.press("Enter")
        other.get_by_role("button", name="Next prompt", exact=True).wait_for()
        editor.get_by_role("button", name="Resume draft", exact=True).click()
        expect(editor.locator("#prompt")).to_have_value("Keep this draft for later")
        assert all("Keep this draft for later" not in request for request in workspace_server)
        browser.close()
