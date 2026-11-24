// fork: the preview page's pointer, as SVG markup, so the page and the
// overlay that draws a scripted take's pointer onto its movie draw the very
// same thing. Nothing from Node or the DOM: the page imports it too.

/**
 * Upstream's finger cursor (`FINGER_CURSOR` in client/simulator/SimulatorView.tsx),
 * copied: a white disc at 45% inside a thin dark rim, with a soft shadow.
 * A test keeps the copy equal to upstream's.
 */
export const FINGER_CURSOR_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'><circle cx='12' cy='12' r='9' fill='rgba(255,255,255,0.45)' stroke='rgba(0,0,0,0.55)' stroke-width='1.25' filter='drop-shadow(0 1px 2px rgba(0,0,0,0.45))'/></svg>";

/** The same while the button is down: a shade darker and more solid. */
export const PRESSED_CURSOR_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'><circle cx='12' cy='12' r='9' fill='rgba(125,125,125,0.6)' stroke='rgba(0,0,0,0.7)' stroke-width='1.25' filter='drop-shadow(0 1px 2px rgba(0,0,0,0.45))'/></svg>";

/** Both are this many CSS px square, with the hotspot at the centre. */
export const CURSOR_SVG_SIZE = 24;

/** A CSS `cursor` value for the markup, hotspot at the centre, as upstream writes it. */
export function cursorCss(svg: string): string {
  const encoded = svg.replace(/</g, "%3C").replace(/>/g, "%3E");
  const hot = CURSOR_SVG_SIZE / 2;
  return `url("data:image/svg+xml,${encoded}") ${hot} ${hot}, pointer`;
}

/**
 * How wide the phone's screen is on the preview page, in CSS px, for sizing
 * the pointer on a movie as it looks on the page. Measured 2026-11-24: an
 * iPhone 17 Pro in a 756×762 window showed 277×603.
 */
export const PAGE_SCREEN_WIDTH_CSS = 277;
