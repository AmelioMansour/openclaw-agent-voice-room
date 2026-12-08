export const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
};

const glyphs = {
  mic: 'M12 15a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v7a3 3 0 0 0 3 3ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-3 0h6',
  micOff: 'M3 3l18 18M9 9v3a3 3 0 0 0 5 2.2M15 9V5a3 3 0 0 0-5.7-1.3M5 11v1a7 7 0 0 0 11 5.7M19 11v1c0 .7-.1 1.3-.3 1.9M12 19v3',
  chat: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H3l1.7-4.2A8.5 8.5 0 1 1 21 11.5Z',
  people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM19 8v6M22 11h-6',
  speaker: 'M11 5 6 9H2v6h4l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14',
  speakerOff: 'M11 5 6 9H2v6h4l5 4V5ZM22 9l-6 6M16 9l6 6',
  keyboard: 'M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10',
  leave: 'M9 21H5V3h4M16 17l5-5-5-5M21 12H9',
  phone: 'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2Z',
  stop: 'M6 6h12v12H6z',
} as const;
export type Glyph = keyof typeof glyphs;

function icon(name: Glyph) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.dataset.glyph = name;
  path.setAttribute('d', glyphs[name]);
  svg.append(path);
  return svg;
}

export function button(text: string, glyph?: Glyph, className?: string) {
  const el = Object.assign(node('button', undefined, className), { type: 'button' });
  if (glyph) el.append(icon(glyph));
  el.append(node('span', text));
  return el;
}

export function relabel(el: HTMLButtonElement, text: string, glyph?: Glyph) {
  const span = el.querySelector('span')!;
  if (span.textContent !== text) span.textContent = text;
  const svg = el.querySelector('svg');
  if (glyph && svg && svg.dataset.glyph !== glyph) svg.replaceWith(icon(glyph));
}
