Filter tabs for a list: one glass pill slides to the active tab and its underline pops in again on every switch.

- Up to 4 tabs; more go into a filter in the header ⋮.
- Height 30px. Text 14px/600 in ink on the ground; the indicator is glass-active with a glass-edge border.
- Hover (a pointer only): a tab that is not active lights up — a faint glass pill (`rgba(var(--tint),.08)`, a `.16` edge) and its text in ink; the side menu's sections and the segmented switch the same way.
- Indicator moves with a 300ms ease; the underline replays `og-pop` (spring) each time (`.moved`).
- Markup: `.og-tabs > .ind + button.on + button…`; the page sets the indicator's left/width from the active button.
