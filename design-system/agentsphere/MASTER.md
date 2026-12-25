# AgentSphere design system

What the app ships today, and the rules behind it. Read this before changing
the UI. The [`ui-ux-pro-max`](../../.claude/skills/ui-ux-pro-max/SKILL.md) skill
gives general guidance; where the two differ, this file wins.

Tokens live in `agentsphere/frontend/app/globals.css` (values, per theme) and
`tailwind.config.ts` (class names). Never write a hex color in a component.

## Principles

1. **The run is the interface.** What is happening, what needs you, and what
   came out must be readable at a glance, without opening anything.
2. **Solid surfaces.** No glass or blur: text sits on opaque panels, so its
   contrast never depends on what is behind it.
3. **One accent.** Violet means "active, or the main action here". Green, amber
   and red only ever mean done, needs you, and failed.
4. **Never color alone.** Every state also has a word or an icon.

## Color

| Class | Use | Light | Dark |
|---|---|---|---|
| `canvas` | Page background | `#f4f5fa` | `#0a0c13` |
| `surface` | Panels, cards | `#ffffff` | `#11141e` |
| `surface-raised` / `surface-sunken` | Toolbars / wells, tracks | `#f9fafd` / `#eef0f7` | `#181c29` / `#0c0f17` |
| `line` / `line-strong` | Dividers / control borders | `#e0e3ee` / `#c4c9dc` | `#252a3b` / `#3e455e` |
| `ink` / `ink-soft` / `ink-muted` | Titles / body / secondary text | `#12141d` / `#3f4659` / `#5b6378` | `#eceef6` / `#bbc1d3` / `#9299b0` |
| `accent` | Fills under white text | `#7c3aed` | `#7c3aed` |
| `accent-fg` / `accent-soft` | Accent text / tinted background | `#6d28d9` / `#f0ebfe` | `#baa2ff` / `#251c42` |

Each status (`running`, `stable`, `pending`, `error`) has three parts: the plain
color for dots and borders, `-fg` for text, `-soft` for backgrounds. Text always
uses the `-fg` color; the plain ones are too light to read.

The theme follows the system until the user picks one. `lib/headScript.ts` sets
it before the first paint, so there is no flash.

## Type

- IBM Plex Sans for the interface. JetBrains Mono for code, ids, file names and
  numbers that change (with `tabular-nums`, so they do not jitter).
- 26px page titles, 13px interface text, 11px (`text-meta`) as the smallest size.
  Fields are 16px on phones, or iOS zooms in on focus.
- Sentence case. Buttons say what they do: "Save changes", "Delete workspace".

## Components

Shared classes are in `globals.css`: `.panel`, `.floating`, `.btn` (`-primary`,
`-ghost`, `-danger`, `-danger-ghost`, `-approve`, `-sm`), `.icon-btn`, `.field`,
`.range`, `.kbd`, `.status-pill`, `.provider-badge`, `.skeleton`.

- One `.btn-primary` per view.
- Dialogs go through `Dialog.tsx` (focus trap, Esc, focus returns to the opener);
  destructive actions through `ConfirmDialog.tsx`; outcomes through `toast()`.
- Icons come from `lucide-react`. Agents use `AgentIcon`, so one agent looks the
  same everywhere. Icon-only buttons need an `aria-label`.
- Every list has four states: loading (skeletons), error with a retry, empty with
  a next step, and filled.

### Step states

| Status | Label | Card |
|---|---|---|
| `idle` | Planned | Dashed border |
| `running` | Running | Violet ring, progress, live text |
| `pending` | Needs approval | Amber ring, Approve and Deny on the card |
| `completed` | Done | Green border |
| `skipped` | Skipped | Dashed border: you denied it, so it is not an error |
| `cancelled` | Stopped | Plain |
| `error` | Failed | Red ring |

## Layout

- `lg` (1024px) and up: sidebar, canvas and a resizable output panel.
- Below `lg`: one pane at a time, with a Graph / Output / Files tab bar.
- Nothing scrolls sideways at 375px. Tab strips that scroll fade at the edges.

## Motion

GSAP, through `lib/motion.ts` (every page) and `lib/motionGraph.ts` (canvas only,
so other pages do not download its plugins).

| Where | What moves | What it tells you |
|---|---|---|
| Edges | Draw in with DrawSVG | How the plan connects |
| Edges into a running step | Packets on MotionPath | Which way work is flowing now |
| Status pill | ScrambleText | This label just changed |
| Card | Settles, shakes or nudges once | Done, failed, needs you |
| Canvas camera | Follows the working row | Where to look; dragging turns it off |
| Tabs | The highlight slides | Where you came from |
| Starting a run | The welcome's orchestrator tile flies into its card (`useHandoff`) | They are the same thing |
| Lists | Rows glide to their new place (`useGlide`) | What left, and that the rest stayed |
| Welcome | Agents fan out; an example sends packets | Which agents that prompt uses |

Rules:

- Motion explains something. Only work in progress loops.
- Continuity over cuts: when something becomes something else, or moves, show it
  travel. This is what the best work in the [GSAP showcase](https://gsap.com/showcase/)
  has in common. Its scroll scenes and full-screen type suit a landing page, not a tool.
- Animate transform, opacity and SVG strokes only.
- First paint never waits for JavaScript: page entrances are CSS
  (`data-reveal`), and text is in the server's HTML.
- Put GSAP code inside `gsap.matchMedia().add(MOTION_OK, …)`. With reduced
  motion, people get the final state at once.
- Never transform a React Flow node itself: it owns that. Animate the card inside.

## Before merging a UI change

- Light and dark, at 1440, 820 and 375px wide.
- Keyboard only: everything reachable, focus visible, Esc closes.
- Reduced motion on: nothing hidden, nothing looping.
- axe reports nothing (WCAG 2.2 A and AA).
