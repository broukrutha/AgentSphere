# AgentSphere design system

Keep the current task, decision or result in view. Show secondary controls when
they become useful. A new workspace opens directly on the prompt.

## Where to change the UI

Paths are relative to `agentsphere/frontend/`.

| File | Responsibility |
| --- | --- |
| `app/globals.css` and `tailwind.config.ts` | Theme tokens, focus styles, buttons, fields, dialogs and typography |
| `app/shell.css` | Header, navigation, side sheets, list pages and agent directory |
| `app/workspace.css` | Prompt, attachment controls, examples and follow-up choices |
| `app/run.css` | Run steps, status, review controls, approvals and result previews |
| `components/SiteHeader.tsx` and `components/Page.tsx` | Shared navigation and page headings |
| `components/run/` | Composer, timeline, step panels and results |
| `components/ResultHistory.tsx` and `components/ResultFile.tsx` | Saved results, file comparison and full sources |
| `lib/promptDraft.ts` | Per-workspace drafts in tab storage |
| `lib/story.ts` | Navigation order derived from live events and saved runs |

## Color and type

Use the semantic tokens when adding controls. They are RGB triplets in
`globals.css`. The root `.dark` class follows the saved preference or the system
theme. The initial theme is set before React loads.

| Purpose | Token | Light | Dark |
| --- | --- | --- | --- |
| Background | `canvas` | #FAFBFD | #111318 |
| Panels and header | `surface` | #FFFFFF | #191C23 |
| Borders | `line` | #E2E6ED | #303641 |
| Primary text | `ink` | #161C28 | #EFF2F9 |
| Secondary text | `ink-muted` | #5E697D | #9DA9BE |
| Primary button | `accent` | #3156DE | #3759DD |
| Links and focus | `accent-fg` | #2B4DC9 | #98B4FF |

Use Geist for interface text and Geist Mono for code and filenames. The prompt
heading scales from 27 to 40 px, page headings from 28 to 34 px and run panel
headings use 20 px. Keep the prompt input at least 16 px on phones. Pair
status colors with a label or an icon. Reserve green for completion, amber for
pending decisions and red for failure or destructive actions.

## Layout and behavior

- **Navigation** keeps the current page underlined. Below 761 px, open the same
  links in a native menu dialog. Search works by click, Ctrl+K or Command+K.
- **Prompt** uses a single column up to 744 px wide. Keep the workspace picker,
  attachments and Run together. Example buttons fill the input for editing and
  disappear once someone writes their own text. Show connection problems
  in place. Announce a healthy connection without adding a banner. Keep
  restored drafts editable and require review if the file selection may have
  changed. A restored prompt must never start a run on its own.
- **Run** follows incoming events. Selecting a recorded step pauses following
  until the user goes back, a new approval arrives or the run ends. Replay
  takes place locally. Only the current connected, paused request can be
  answered. Keep all arguments visible for review before a grouped decision.
- **Results** fit short text and scroll longer documents. Render HTML inside
  a sandboxed frame at the available width. At workspace widths of 830 px or
  less, a native step selector replaces the rail. This also applies when a
  resizable Details panel narrows the workspace on desktop.
- **History** compares a saved result to the current one. Pair color with
  plus and minus signs and line counts. Show file contents on expansion and
  keep both full versions available for copying and review.
- **Directory and lists** share a column up to 1104 px wide. Filter agents
  by name or skill. Preserve unfinished settings while switching agents on
  the same page. Keep long names and empty searches usable at phone widths.

## Review checklist

1. Check light and dark themes at 320 px, a typical phone width and desktop.
   Include long names, attachments and both empty and populated lists.
2. Navigate with Tab, Enter and Escape. Check focus on open and close, visible
   labels, keyboard shortcuts and feedback for interrupted or rejected actions.
3. Check reduced motion. Opening a page, reading results and answering an
   approval should never depend on a transition finishing.
4. Run the frontend checks and the [Chromium tests](../../README.md#optional-browser-tests)
   for changes to navigation, prompts, approvals, history or results.
