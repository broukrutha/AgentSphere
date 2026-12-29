# AgentSphere design system

What the app ships today, and the rules behind it. Read this before changing
the UI. The [`ui-ux-pro-max`](../../.claude/skills/ui-ux-pro-max/SKILL.md) skill
gives general guidance; where the two differ, this file wins.

| Where | What |
|---|---|
| `agentsphere/frontend/app/globals.css` | Colour tokens per theme, shared controls |
| `agentsphere/frontend/app/stage.css` | The stage, screens, layouts for each screen shape |
| `agentsphere/frontend/app/workspace.css` | Start screen, orbital artwork, shared workspace colours and navigation |
| `agentsphere/frontend/tailwind.config.ts` | Class names for the tokens |
| `agentsphere/frontend/lib/stage/` | Particles, giant words, the GSAP timeline |

## The idea

One stage sits behind every page and never unloads. It has three materials, and
each one tells you something:

1. **Colour fields** say what kind of moment this is.
2. **One title** says where you are. Run steps use large animated words. The
   start screen puts the question below the sphere and list pages keep space
   beside the title for data.
3. **Particles** are the work itself. They are never swapped, only rearranged:
   prompt → sphere → agents → ring → your result.

Text and controls stay clear of the particles. The prompt, its toolbar and the
example prompts form one column with a maximum width of 780px.

## Principles

1. **The run is the interface.** What is happening, what needs you, and what came
   out are readable at a glance. Everything else is behind **Details**.
2. **Nothing cuts.** When something becomes something else, the same points and
   letters travel there. This is what the best work in the
   [GSAP showcase](https://gsap.com/showcase/) has in common.
3. **A run can be replayed.** Whatever a run animates goes on the story timeline,
   so dragging the handle back undoes it.
4. **Never colour alone.** Every state also has a word.

## Colour

Three colours carry the stage. They are the same in both themes.

| Colour | Means | Where |
|---|---|---|
| Violet `#7a44f5` | Start and finish | Start screen accents, Done, giant words on neutral ground |
| Night `#120726` | Agents at work | Agents page, text on violet and coral |
| Coral `#ff5f3d` | Needs you, or went wrong | Permission, failed runs, unsaved settings |

The neutral ground of a run follows the theme. The start screen and list pages
use the same theme-aware wash and panel colours in `workspace.css`. The sky
starts at `#faf9ff` in light mode and `#100c20` in dark mode.

| Class | Use | Light | Dark |
|---|---|---|---|
| `canvas` | Neutral ground | `#f2eeff` | `#120726` |
| `surface` | Sheets, dialogs | `#ffffff` | `#1d0f38` |
| `surface-raised` / `surface-sunken` | Toolbars / wells, tracks | `#faf8ff` / `#ebe5fd` | `#271747` / `#180a30` |
| `line` / `line-strong` | Dividers / control borders | `#d9cff5` / `#b7a6e5` | `#3a2a63` / `#624c98` |
| `ink` / `ink-soft` / `ink-muted` | Titles / body / secondary text | `#120726` / `#423462` / `#5b4d7c` | `#f4f0ff` / `#d2c7ec` / `#b0a2d4` |
| `accent-fg` / `accent-soft` | Accent text / tinted background | `#622bdb` / `#e6ddff` | `#c4b0ff` / `#38206e` |

Each status (`running`, `stable`, `pending`, `error`) has three parts: the plain
colour for dots and borders, `-fg` for text, `-soft` for backgrounds. Text always
uses the `-fg` colour.

**Text on the stage** never names a colour. `[data-act]` on `.stage-root` says what
is behind the page, and `--on`, `--on-soft`, `--solid` and `--on-solid` follow it.
Add `.on-field` to a screen so its focus rings follow too.

A finished result sits on `.paper`, which keeps the light tokens in both themes.
The theme follows the system until someone picks one; `lib/headScript.ts` sets it
before the first paint.

## Type

- **Archivo**, a variable font with a width axis, for everything. The giant words
  use that axis. `fitWord()` widens "Done" and narrows "Research + Strategy"
  while leaving space for the approval ring and result sheet. **JetBrains Mono** for code, ids and file names.
- `.headline` for the one title in a panel, 24px for dialog titles, 17px body text
  on the stage, 15px controls, 13px in Details. Fields are 16px on phones, or iOS
  zooms in on focus.
- Sentence case and plain words. Buttons say what they do: "Deny and skip it",
  "Watch it again". Errors say what went wrong and what to do next; model names and
  status codes go to the server log.
- Times are relative in lists ("5 min ago"), with the full date as the title.
  Never show an id where there is a name.
- Text that is still being written reads as text: `lib/plain.ts` holds back half a
  table row and any loose Markdown.

## Screens

| Screen | Built from |
|---|---|
| Workspace | `Composer` (one question, one field), then `RunScreen`: panel, `HoldToAllow`, `ResultSheet`, `Timeline` |
| Agents | A carousel with one agent per screen; settings open beside it |
| Workspaces, Tools, Logs, not found | `StagePage`: word, particles that show real data, one line, one action, the list |

`HomeOrbit` draws the light, waves and rings. The stage measures the same
element to place the animated globe. Keep the examples in a single row on
wide screens and stack them when the form is narrow. Keep the connection
status below the prompt even on short screens. Reconnect keeps the draft.

The header opens **History** in a side sheet. Compare files by their full paths.
Use words for each change and show saved and current text together. Keep copy
and export actions reachable at phone widths. A copy opens in its own workspace.

The file drawer shows the selected character count. An oversized selection
blocks Run and links back to the drawer. Unchecked files stay available to read.
Graph cards send people back to the live approval screen. Show the full set of
tool arguments there, including requests arriving from parallel agents.

On `StagePage` the particles illustrate the data when available. Workspaces shows a planet for
each recent workspace, sized by its tokens. Logs shows a column for each run, tall
if it took long and coral if it failed.

Shared parts: `.pill` (`-ghost`), `.chip`, `.disc` on the stage. `.btn`, `.icon-btn`,
`.field`, `.kbd`, `.status-pill` on sheets. Side panels go through `SideSheet`,
modals through `Dialog`, destructive actions through `ConfirmDialog`, outcomes
through `toast()`. Icons come from `lucide-react`; agents always use `AgentIcon`.

Every list has four states: loading, error with a retry, empty with a next step,
and filled.

## A run, beat by beat

`lib/story.ts` turns what the socket reports into beats. `lib/stage/stage.ts` gives
each beat its part of one GSAP timeline.

| Beat | Word | Particles | Ground |
|---|---|---|---|
| Plan | Plan | The sphere | Neutral |
| Step | What the agents do | The sphere splits into the team; working agents come to the front and stream points from the core | Neutral |
| Question | Allow? | Everyone closes into one ring; holding the button fills it | Coral |
| Merge | Merge | Points stream back into the core | Neutral |
| Done | Done | The core opens into the sheet your result is on | Violet |
| Stopped, failed | Stopped, Failed | They drop to the floor | Neutral |

While agents work in parallel, the panel stays with one until it is done
(`useFollowed`); the chips switch. While it searches, the panel lists the searches.
A failed run offers **Try again** first, and a stopped one **Start again**.

To add a beat: extend `buildStory`, then `append` and `leave` in the stage. Use
`tween()` there rather than `gsap.to`, so that it also plays backwards.

## Layout

`lib/stage/screen.ts` and the media queries in `stage.css` name the same three shapes.

- **Wide**: text at the left, particles at the right.
- **Tall** (up to 760px): particles above, text below.
- **Flat** (up to 480px high): a phone held sideways, with a smaller word.

React lays out the page and marks spots with `data-anchor` (`hub`, `ring`, `sheet`,
`icon`, `room`). The stage measures those and aims the points at them, so never
position particles by hand. A panel beside the page calls `stage.room()`.

- Giant words start at the left edge, in line with the text below them.
- **Details** beside the run shows the result, so the result sheet steps back while
  it is open, and agent names on the orbit go when there is no room for them.
- Text that grows has a height in whole lines (`lh`), so no line is cut in half.
  Where space is short, drop a level (the tasks in the plan, the step names on the
  timeline) before making text smaller.

## Motion rules

- Motion explains something. Only the particles drift on their own, and the command
  palette can hold them still.
- Animate transform, opacity, clip-path and shader uniforms only.
- The server renders the orbit and question before the stage starts. On screens
  up to 480px high, the prompt takes the space of the illustration.
- **Reduced motion**: no drift, no flights. Words and colours fade, and points are
  simply in their next place. A frame is only drawn when it differs from the last
  one, so anything new that a frame depends on belongs in `signature`.
- The launch letters are violet on a light page and white on a dark one.
- **No WebGL** (`html.no-gl`): words, colours and text still tell the run. The ring
  is drawn in CSS and agents show their icon.
- A slow GPU gets fewer pixels first, then every other frame.

## Focus

- A sheet or dialog opens with focus on its `[data-autofocus]` element, and gives it
  back when it closes.
- When a step ends, its buttons go with it. `RunScreen` then takes the focus, so the
  next Tab reaches the next step's button and not the top of the page.

## Before merging a UI change

- Light and dark, at 1440, 1024, 390 and 320px wide, and at 844 × 390.
- A whole run, then: deny, stop, a failure, re-running one agent, replay, reload.
- Keyboard only: everything reachable, focus visible, Esc closes, Enter allows.
- Reduced motion on, and once with WebGL off.
- axe reports nothing (WCAG 2.2 A and AA).
