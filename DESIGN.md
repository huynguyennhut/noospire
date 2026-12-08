---
name: Noospire Console
description: Obsidian Dark / Warm Light operational ledger for continuous security assessment, owner-first.
colors:
  obsidian-ground: "#09090b"
  obsidian-rail: "#0c0c0e"
  obsidian-panel: "#0e0e11"
  obsidian-raise: "#17171a"
  obsidian-sunk: "#070708"
  hairline: "rgba(255, 255, 255, 0.075)"
  hairline-strong: "rgba(255, 255, 255, 0.15)"
  ink: "#fafafa"
  ink-2: "#b4b4bc"
  ink-3: "#8d8d96"
  primary-white: "#fafafa"
  primary-white-hover: "#e4e4e7"
  paper-ground: "#f5f3ee"
  paper-rail: "#eeebe4"
  paper-panel: "#fffefb"
  paper-raise: "#f4f1ea"
  paper-sunk: "#ebe7df"
  paper-hairline: "rgba(41, 37, 36, 0.11)"
  paper-ink: "#1c1917"
  paper-ink-2: "#4a4541"
  paper-ink-3: "#6b655f"
  paper-primary-hover: "#3a3532"
  sev-critical: "#fb7185"
  sev-high: "#fb923c"
  sev-medium: "#fbbf24"
  sev-low: "#34d399"
  sev-info: "#38bdf8"
  sev-critical-fill: "rgba(244, 63, 94, 0.17)"
  sev-high-fill: "rgba(249, 115, 22, 0.17)"
  sev-medium-fill: "rgba(245, 158, 11, 0.16)"
  sev-low-fill: "rgba(16, 185, 129, 0.15)"
  sev-info-fill: "rgba(14, 165, 233, 0.15)"
  paper-sev-critical: "#be123c"
  paper-sev-high: "#c2410c"
  paper-sev-medium: "#a16207"
  paper-sev-low: "#047857"
  paper-sev-info: "#0369a1"
typography:
  display:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "24px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.012em"
  title:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14.5px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  control:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 500
    lineHeight: 1.4
  meta:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: "Be Vietnam Pro, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.3
  value-mono:
    fontFamily: "ui-monospace, SFMono-Regular, JetBrains Mono, Menlo, Consolas, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.6
rounded:
  cell: "3px"
  sm: "4px"
  frame: "6px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  frame: "18px"
  gap: "20px"
  page: "28px"
components:
  button-primary:
    backgroundColor: "{colors.primary-white}"
    textColor: "{colors.obsidian-ground}"
    rounded: "{rounded.frame}"
    padding: "0 14px"
    height: "36px"
    typography: "{typography.control}"
  button-primary-hover:
    backgroundColor: "{colors.primary-white-hover}"
  button-secondary:
    backgroundColor: "{colors.obsidian-panel}"
    textColor: "{colors.ink}"
    rounded: "{rounded.frame}"
    padding: "0 14px"
    height: "36px"
  button-secondary-hover:
    backgroundColor: "{colors.obsidian-raise}"
  button-ghost:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.frame}"
    padding: "0 14px"
    height: "36px"
  button-danger:
    textColor: "{colors.sev-critical}"
    rounded: "{rounded.frame}"
  button-danger-hover:
    backgroundColor: "{colors.sev-critical-fill}"
  button-sm:
    height: "30px"
    padding: "0 10px"
  input:
    backgroundColor: "{colors.obsidian-sunk}"
    textColor: "{colors.ink}"
    rounded: "{rounded.frame}"
    padding: "0 12px"
    height: "38px"
  frame:
    backgroundColor: "{colors.obsidian-panel}"
    rounded: "{rounded.frame}"
    padding: "18px"
  nav-item-active:
    backgroundColor: "{colors.obsidian-raise}"
    textColor: "{colors.ink}"
    rounded: "{rounded.frame}"
    height: "34px"
  sev-cell-critical:
    backgroundColor: "{colors.sev-critical-fill}"
    textColor: "{colors.sev-critical}"
    rounded: "{rounded.cell}"
    size: "30px x 22px"
  sev-cell-zero:
    textColor: "{colors.ink-3}"
    rounded: "{rounded.cell}"
    size: "30px x 22px"
  pill-ok:
    backgroundColor: "{colors.sev-low-fill}"
    textColor: "{colors.sev-low}"
    rounded: "{rounded.pill}"
    height: "22px"
  tag:
    backgroundColor: "{colors.obsidian-raise}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.cell}"
    height: "20px"
---

# Design System: Noospire Console

## Overview

**Creative North Star: "The Night Ledger"**

The console is a ruled operational ledger, not a showcase. A non-technical owner opens it daily to learn one thing per site: does it need me, and what do I do next. Every surface is a hairline-ruled frame on a near-black obsidian ground (or warm paper in light), dense in the way a well-kept accounts book is dense: rows, columns, tabular numerals, one action per row. Colour is withheld so that when it appears it means severity and nothing else.

The world is inherited and binding (PRODUCT.md, "Obsidian Dark / Warm Light Liquid Glass"), but the build narrows "glass" to where content actually scrolls beneath a surface: the sticky top bar, the onboarding action bar and the drawer's scrim layer. Everything else is flat panel plus a 1px top inset highlight. The brand commitment names Inter/system sans; the shipped console uses self-hosted Be Vietnam Pro so Vietnamese diacritics stack correctly. The build wins; treat Be Vietnam Pro as the system face.

Rejected by the build: KPI hero tiles, donut charts, grids of floating glass cards, load choreography, decorative colour.

**Key Characteristics:**
- Ruled hairline frames (1px, 6px radius) with a top inset highlight; no floating cards.
- Monochrome ink in three steps; colour only by severity law.
- One white (dark) / ink (light) primary button style; it marks the most urgent action.
- Mono type only for values a person might copy: URLs, paths, IDs, tokens, evidence.
- 160ms state transitions; nothing animates on load except loading indicators.
- Vietnamese first, plain language; technical detail is disclosed, never leading.

## Colors

A neutral monochrome base in two worlds (obsidian, warm paper) with five severity hues as the only chromatic voice.

### Primary
- **Obsidian White** (primary-white / paper-ink in light): the single primary button fill and the "on" state of switches, checkboxes and current onboarding step. In light theme the primary inverts to warm near-black ink with paper text.

### Neutral
- **Obsidian Ground / Paper Ground**: page background.
- **Obsidian Rail / Paper Rail**: the left navigation rail and auth side panel; one step off the ground.
- **Obsidian Panel / Paper Panel**: frames, drawers, toasts, secondary buttons.
- **Raise**: hover rows, active nav item, tags.
- **Sunk**: inputs, segmented control track, notices, code blocks, drawer footer, discovery group heads.
- **Hairline / Hairline Strong**: every rule and border. Strong is for controls (buttons, inputs, pills) and floating surfaces (drawer edge, action bar).
- **Ink / Ink 2 / Ink 3**: primary text, secondary text (ledes, prose, ghost buttons), tertiary meta (column heads, timestamps, sub-lines). Ink 3 measures 5.1 to 5.9:1 on its grounds; it is the floor, never go lighter.

### Severity (the only accents)
- **Critical rose, High orange, Medium amber, Low green, Info sky**: each has an ink and a translucent fill. Dark uses the bright 400-step inks; light swaps to deep 700-step inks (paper-sev-*) so text on fill stays AA.

### Named Rules
**The Severity Law Rule.** Chromatic colour appears only as a severity ink or fill. Status pills and notices borrow these same five hues (ok = low green, wait = medium amber, bad = critical rose, running = info sky); no sixth hue exists.

**The Zero Is Grey Rule.** A count of zero is never coloured. Zero cells drop to ink-3 on a hairline outline at weight 400, so a row with nothing open reads quiet.

## Typography

**Body Font:** Be Vietnam Pro 400/500/600/700, self-hosted (latin, latin-ext, vietnamese subsets; SIL OFL), with ui-sans-serif/system-ui fallback.
**Label/Mono Font:** ui-monospace stack at 0.92em, for values only.

**Character:** One humanist sans carries everything; hierarchy comes from weight and a tight size ladder, not from a second face.

### Hierarchy
- **Display** (600, 28px, 1.25, -0.02em): the auth side claim only.
- **Headline** (700, 24px, 1.2): page `h1` and auth form heading. Drawer title steps down to 600 / 17px.
- **Title** (600, 14.5px): frame headings. Empty-state heading 600 / 15px; engine and discovery group heads 600 / 13.5px.
- **Body** (400, 14px, 1.55): default text; prose capped at 68 to 72ch.
- **Control** (500, 13.5px): buttons, nav items, table cells. Small buttons and segmented items 12.5px.
- **Meta** (12.5px): sub-lines, help, field labels (600, ink-2), section titles (600, ink-3).
- **Label** (600, 11.5 to 12px): column heads, pills, severity chips, nav counts. Sentence case; no uppercase tracking.
- **Numbers**: strip values 600 / 20px tabular; severity cells 600 / 12px tabular.

### Named Rules
**The Values-Only Mono Rule.** Monospace is for things a person could copy: URLs under a site name, discovered paths, API keys, evidence blocks. Never for headings, labels or numbers (numbers get tabular numerals in the sans).

## Layout

A fixed 232px left rail (wordmark, organization card with status pill, nav, optional platform section, account foot) beside a fluid main column. The main column opens with a 56px sticky top bar (menu, breadcrumb title, VI/EN, theme), then content at max 1240px with 28px side padding and 72px bottom.

Pages follow one rhythm: page head (h1, one-sentence lede, actions right), then frames 20px apart. The home grid is `2fr / minmax(280px, 1fr)` (urgent list beside the daily-scan control), then the full-width site ledger. Frame internals: 14px x 18px heads with a hairline below, 18px body, flush body for ledgers and lists. Stat strips are one ruled row with internal dividers.

Breakpoints:
- **1080px**: two-to-one grids stack.
- **900px**: the rail becomes a 272px off-canvas sheet behind the menu button; content padding 20px x 16px; form and 1:1 grids go single column; strips wrap to two columns; auth side panel hides; `hide-sm` columns drop.
- **600px**: the ledger unstacks into cards (no thead, each row a vertical stack of its cells); list rows wrap with the title on its own line; the action bar wraps its count above its buttons.

## Elevation & Depth

Flat by default, depth by tone. Ground, rail, panel, raise and sunk are five tonal steps; frames sit on the ground with a hairline and a 1px top inset highlight (white 4.5% dark, white 90% light). Shadow exists only for surfaces that float over content.

### Shadow Vocabulary
- **Pop** (`0 18px 48px -12px rgba(0,0,0,.7), 0 2px 6px rgba(0,0,0,.4)`; light uses warm 28% / 10%): drawer, toast, sticky action bar, off-canvas rail.
- **Top highlight** (`inset 0 1px 0 rgba(255,255,255,.045)`): every frame, strip and organization card.

### Named Rules
**The Glass Where It Scrolls Rule.** Backdrop blur (18px, saturate 140%) is used only on the sticky top bar and the sticky onboarding action bar, because content passes beneath them. Frames, cards and the drawer body are opaque.

## Shapes

Gently squared: frames, buttons, inputs, notices, drawer-adjacent surfaces and toasts at 6px; segmented items and checkboxes at 4px; severity cells, chips and tags at 3px; pills and switches fully round. Borders are always 1px hairlines; no doubled or thick strokes. Icons are one authored stroke set on a 24px grid at 1.7 stroke with round caps, drawn at 16px (20px large, 22px in empty states).

## Components

### Buttons
- **Shape:** 36px tall, 6px radius, 14px side padding; small 30px / 10px.
- **Primary:** white fill, obsidian text, weight 600 (inverted in light). Used for the page's add action and for each ledger row's urgent "fix n issues" next action.
- **Secondary:** panel fill, strong hairline. **Ghost:** transparent, ink-2. **Danger:** critical ink, critical fill on hover.
- **States:** 160ms background/border/colour; 1px press-down on active; busy swaps the icon for a spinner and disables.

### Two-step destructive confirm
No modal. The first press arms the button (turns danger, alert icon, confirm label) for 4 seconds; the second press runs. Used for revoking keys, removing integrations and removing a site.

### Severity cells and chips
- **Cells:** five 30 x 22px cells (critical to info), tabular, filled only when non-zero; the group carries one spoken aria-label. Large variant on site pages adds the severity name under each count.
- **Chip:** 22px, 3px radius, a 6px dot plus severity name, on its fill. Leads each urgent list row and the drawer subtitle.

### Pills and tags
Round 22px status pills with a dot (scan, organization, finding status, ownership). Neutral pill is an outlined ink-2 capsule; toned pills take a severity fill. Running pills pulse their dot. Tags are 20px squared neutral labels for facts (KEV, role, redirect, engine).

### Ledger
The signature surface: a ruled table with 12px ink-3 column heads, 13px x 18px cells, hairline row rules, whole-row click target, site name in 600 over its URL in 12px mono. The last column is always the single next action, chosen in priority order: fix urgent issues (primary), scanning (disabled), check error, scan now / first scan. Stacks to cards at 600px.

### List rows
Non-tabular rows (urgent findings, members, activity, monitored paths): 12px x 18px, a leading chip or icon, a two-line title/sub-line that ellipsizes, a trailing time. Keyboard-operable when clickable (role button, Enter/Space).

### Frames and strips
Frame = panel + hairline + top highlight + optional head with title, sub-line and right actions. Strip = one ruled row of label/value pairs, never hero tiles.

### Inputs, switch, segmented control
- **Inputs:** 38px (48px large for the paste-a-URL field), sunk fill, strong hairline, 6px radius; focus turns the border to ink with a 3px ink-at-14% ring; invalid takes a critical border.
- **Checkbox:** 16px custom, ink fill when checked. **Switch:** 36 x 20px, ink track when on, `role="switch"`.
- **Segmented control:** sunk track, 28px items, selected item on panel with a strong hairline; `aria-pressed`.

### Notices and empty states
Notices: icon + text on sunk (neutral) or a severity fill (ok / warn / bad) with the icon in the severity ink and text in ink. Empty states: centred icon, 15px title, a sentence capped at 52ch, optional one action; a missing scan is a named gap, never a pass.

### Disclosure
`details.more`: a 12.5px ink-2 summary with a rotating chevron. Holds secondary triage actions and engine "Chi tiết kỹ thuật" (technical detail) so plain-language copy leads.

### Drawer, action bar, toasts
- **Drawer:** right side, min(620px, 100vw), panel with strong left hairline and pop shadow over a scrim; slides 24px / 220ms; focus trapped, Escape closes, focus returns to the opener. Sunk footer holds actions.
- **Action bar:** sticky 16px from the bottom of onboarding, glass, live selected count (`aria-live`) beside the single confirm.
- **Toasts:** bottom-right, panel + pop shadow, ok/bad icon tone, `role="status"` polite live region.

### Navigation
34px rail items, 13.5px / 500 ink-2; hover and current take raise fill, current adds an inset hairline and `aria-current="page"`. Counts sit right in tabular ink-3, critical-ink when urgent findings exist. The brand emblem (/brand/logo-white-emblem.png, pre-existing brand asset, not produced by this build) is inverted by CSS filter in light theme.

## Do's and Don'ts

### Do:
- **Do** put every new surface in a ruled frame (panel, 1px hairline, 6px radius, top inset highlight) on the ground.
- **Do** give every site or item row exactly one next action, and make it primary only when it addresses critical/high findings.
- **Do** show severity with the five-cell group or a severity chip, filled only when the count is non-zero.
- **Do** reuse the five severity hues for status tones (ok, wait, bad, running); add none.
- **Do** set values a person could copy (URLs, paths, keys, evidence) in mono; keep numbers in tabular sans.
- **Do** write Vietnamese first in plain owner language with EN parity, and place jargon behind "Chi tiết kỹ thuật".
- **Do** use the two-step inline arm-and-confirm for destructive actions.
- **Do** keep transitions at 160ms on the house ease (`cubic-bezier(0.16, 1, 0.3, 1)`), drawer 220ms, and let `prefers-reduced-motion` reduce all of it.
- **Do** keep the 2px ink focus outline at 2px offset, the skip link, labelled fields, and polite live regions for async results.
- **Do** show missing scans, identities or data as named coverage gaps in an empty state or notice.

### Don't:
- **Don't** use colour for brand, decoration, links, charts or section accents; links are underlined ink.
- **Don't** build KPI hero tiles, donut charts or grids of floating cards; use a strip or the ledger.
- **Don't** blur or glass a surface unless content scrolls beneath it.
- **Don't** colour a zero count or set any text lighter than ink-3.
- **Don't** set headings, labels or counts in monospace.
- **Don't** open a modal to confirm a destructive action.
- **Don't** add uppercase tracked labels above headings; section labels stay sentence case.
- **Don't** animate on page load; only loading indicators (spinner, skeleton shimmer, discovery progress bar, running-pill pulse) move.
