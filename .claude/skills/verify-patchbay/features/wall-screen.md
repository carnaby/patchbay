# Wall screen

Presentation mode shows a dashboard on a TV or wall screen: no toolbar, live numbers, and nothing a stray touch can
leave broken, because nobody is there to fix it.

## Sub-features

- `wall-start` the present button hides the toolbar and puts `present=1` in the address.
- `wall-bar-hides` the bar with **Exit** fades out when nobody touches the screen.
- `wall-live` the numbers keep changing with no input.
- `wall-wake`, `wall-stray-tap` a touch where the hidden Exit button is only brings the bar back.
- `wall-exit` a second touch on the visible button ends the presentation.
- `wall-link` a link with `present=1` starts without a click.
- `wall-maximise`, `wall-unattended-close`, `wall-still-presenting` a maximised widget closes by itself after 30
  seconds and the presentation goes on.

## How to get to it (user's view)

- The toolbar button **Present on a screen (F)**. The script does this.
- A link with `?present=1`, as a TV would open it. The script does this.
- The F key, or **More actions → Present on a screen** on a narrow screen. Not driven.

## Driving it

`node .claude/skills/verify-patchbay/scripts/wall-screen.mjs <run>`

1. Creates a dashboard from **Live signal** on a 1920 × 1080 touch screen and starts the presentation.
2. Waits without input until the bar is gone and a number has changed.
3. Touches the place of the hidden Exit button, then touches it again.
4. Opens the `present=1` link in a new tab, maximises a widget and leaves it alone.

**Proof:** `01-unattended.png` and `02-unattended-later.png` show different numbers and no bar; `03-bar-awake.png` still shows
the presentation; `06-back-to-the-board.png` shows the whole board again.

## Gotchas

- Touch has to last a moment (the script holds it for 80 ms). An instant tap passes even when the waking touch would
  press Exit.
- Any pointer movement keeps the bar visible and restarts the 30 seconds.
- The script takes at least 30 seconds because it waits for the real timer.
- Keeping the screen awake (Wake Lock) and how a TV's own browser behaves are not covered.
