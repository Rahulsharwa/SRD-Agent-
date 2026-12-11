# Page design contract

Every page in AgentSDR is built the way `/analytics` and `/outreach/campaigns`
are built. This file is the checklist. The reference implementations to read
before building a page:

- `src/components/outreach/CampaignListClient.tsx` — a list page
- `src/components/outreach/CampaignDetailClient.tsx` + `AnalyticsTab.tsx` — a detail page
- `src/components/analytics/views/OverviewView.tsx` — dashboard cards
- `src/components/Sidebar.tsx` — navigation

## Building blocks

| Need | Use |
|---|---|
| Page width and padding | `PageContainer` (`./PageHeader`) |
| Title, description, badge, back link, actions | `PageHeader` |
| Page-level sections (Analytics / Leads / Sequence) | `PageTabs` |
| Live figures on a detail page ("today", "next send") | `StatRow` |
| Headline numbers | `KpiStrip` + `KpiCell` (`@/components/analytics/kit/KpiStrip`) |
| Any card | `Frame` + `FrameHeader` + `FramePanel` (`@/components/analytics/kit/Frame`) |
| Charts | `ChartCard`, `TimeSeriesChart`, `DonutChart`, `FunnelChart`, `BarList`, `SegmentedBar` from the Analytics kit |
| Nothing to show | `EmptyState` |
| Loading | `Skeletons` (`ListPageSkeleton`, `DetailPageSkeleton`, `SplitPaneSkeleton`, `TableSkeleton`, `Skeleton`) |
| Controls | AlignUI in `@/components/alignui/*`: `Button`, `Input`, `Select`, `SegmentedControl`, `Dropdown`, `Popover`, `Modal`, `Badge`, `Table`, `Tooltip`, `Pagination`, `Avatar` |

Do not hand-roll a card, header, tab bar, badge or empty state that one of
these already provides.

## Layout

- White page (`bg-bg-white-0`). Content sits in Frames: a grey outer frame
  that carries the header, a white inner panel that carries the content.
- A list page: `PageHeader` (primary action on the right) → optional
  `KpiStrip` of 3–5 numbers that answer "how is this going?" → one Frame
  holding the list, with filters and search in its header.
- A detail page: `PageHeader` with `back` and a status badge → `StatRow` →
  `PageTabs` → Frames.
- An inbox (split pane): header, then a list pane and a reading pane side by
  side filling the viewport height; the list pane scrolls on its own.
- Grids use `grid grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-5`.
- Works at 390 px wide with no horizontal page scroll: wide tables go in an
  `overflow-x-auto` wrapper with a `min-w-[…]` on the table.

## Design tokens

Everything below already exists in `src/app/globals.css` (AlignUI). Use these
and nothing else; `designSystem.test.ts` fails on hand-picked text sizes,
stock shadows, raw palette colours, uppercase labels and gradients.

**Type: one role per size.** No `text-[13px]`, `text-sm`, `uppercase` or
`tracking-wide`; labels are sentence case.

| Role | Class |
|---|---|
| Page title | `text-title-h5` (in `PageHeader`) |
| Section heading inside a page | `text-label-md`, or `text-label-sm` for a divider (`SectionHeading`) |
| Card / dialog title | `text-label-sm`, dialog title `text-label-md` |
| Body, form values | `text-paragraph-sm` |
| Help, meta, table sub-lines | `text-paragraph-xs` |
| Field labels, buttons, tabs, column heads | `text-label-sm`; compact `text-label-xs` |
| The one big number of a figure | `text-title-h4`–`h6`, `tabular-nums` |

Weight comes with the family (label = 500, paragraph = 400). Add
`font-semibold` only to a title-like label. Nothing smaller than 12px except a
glyph inside an icon or avatar.

**Spacing:** Tailwind's 4px steps, in this rhythm: inside a control 2–3,
between related items 2–3, card padding 4 (`sm:5`), between cards 4 (`lg:5`),
between page sections 6–8.

**Colour roles:** text `text-text-strong-950` (ink), `-sub-600` (secondary),
`-soft-400` (meta, placeholders; still ≥ 4.5:1); surfaces `bg-bg-white-0`
(panel), `bg-bg-weak-50` (sunken / frame); lines `stroke-soft-200`, stronger
`stroke-sub-300`; action `primary-*`; state `error-*`, `warning-*`,
`success-*`, `information-*`, always with words. AI actions `ai-*`.

**Radii:** frame `rounded-2xl` → card / panel / dialog `rounded-xl` → control
(button, input, menu) `rounded-lg` → small chip or menu item `rounded-md` →
pill and dot `rounded-full`.

**Borders and shadows:** a card is a `ring-1 ring-inset ring-stroke-soft-200`
(or a border), plus at most `shadow-regular-xs`. Only floating layers (menus,
popovers, dialogs, toasts) take `shadow-regular-md`. No glows, no gradients.

**Buttons:** AlignUI `Button`. One `variant="primary"` per view (the main
action); `neutral` / `stroke` for secondary; `ghost` for toolbars and rows;
`error` for destructive. `AiAction` for "ask the AI". A disabled button says
why (tooltip or the line beside it).

**Forms:** AlignUI `Input` / `Select` / `Textarea`, with a visible label
(`text-label-sm`), help below in `text-paragraph-xs text-text-sub-600`, and
the error under the field in `role="alert"` `text-paragraph-xs text-error-base`.

**Focus:** every interactive element shows `focus-visible:ring-2
focus-visible:ring-primary-base` (AlignUI controls do this already). Never
`outline-none` without a replacement ring.

**Motion:** state changes only (fade, 150 ms). Spinners only inside the
control that is working; no shimmer, no decorative pulse. Live indicators
(a call in progress) may pulse.

## Type and colour

- Title `text-title-h5`; card titles `text-label-sm`; descriptions
  `text-paragraph-xs`/`-sm text-text-sub-600`.
- Numbers are text tokens (`text-text-strong-950`, `tabular-nums`) — never
  link-blue, never the series colour.
- Primary actions are AlignUI `Button variant="primary"` (the blue). No
  indigo/purple/raw Tailwind palette colours (`bg-indigo-50`, `text-slate-600`,
  `bg-[#…]`) — use the tokens.
- Channel identity: `CHANNEL_META` in `@/components/analytics/theme`
  (Email orange, LinkedIn blue, WhatsApp green — `HUE` in theme.ts). Status colours
  (`STATUS`) only for good/warning/critical states, always with a label.

## Tables

- AlignUI `Table` inside `FramePanel className="p-2 sm:p-2"` (or `overflow-x-auto`).
- `Table.Head scope="col" className="px-4"`, cells `px-4`, `Table.Body spacing={4}`.
- First column: avatar/icon + name + one muted sub-line. Truncate long text
  and put the full value in `title`.
- A clickable row is also keyboard-reachable: `tabIndex={0}` and Enter opens
  it; cells holding their own buttons stop propagation.
- Status: AlignUI `Badge` `variant="lighter"` with `Badge.Dot`.
- Row actions: one ghost `…` button opening a `Dropdown`.
- No selection checkboxes unless a bulk action exists.
- Counts and dates right-aligned only when they are numeric columns.

## Filters

- ≤ 5 options with counts: `SegmentedControl` in the Frame header.
- More: AlignUI `Select`, or a `Popover` filter menu.
- Search: `Input size="small"` with `RiSearchLine`.

## States

- Route loading: a `loading.tsx` next to the page that renders the matching
  skeleton from `Skeletons`.
- Client fetch, first load: skeleton rows in place of the table/list.
- Client refetch: keep the old rows, dim them (`opacity-60`), `aria-busy`.
- Empty: `EmptyState` saying what is missing and what to do, with the action
  when there is one. "No matches" is different from "nothing yet".
- Errors: an inline `role="alert"` message with a retry where possible.

## Rules

- Keep every existing capability: each action, modal, API call and
  keyboard path still works. This is a redesign, not a rewrite of logic.
- Remove controls that do nothing.
- Every change should make the page easier to read or act on.
