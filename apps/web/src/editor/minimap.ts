import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import type { Extension } from '@codemirror/state';

/**
 * A minimap gutter down the right edge of the editor, VS Code style.
 *
 * We paint a scaled-down version of the document onto a `<canvas>`, plus a
 * translucent overlay that tracks the visible viewport. Clicking the minimap
 * scrolls the editor; dragging the viewport handle drags the scroll position.
 *
 * The full-featured community minimap (`@replit/codemirror-minimap`) covers
 * highlight-aware rendering, but it is a big dep for a one-line "yes we
 * have a minimap" milestone. This implementation renders each line as a row
 * of small blocks per non-space token — enough for a reader to spot the
 * shape of the file and use it as a scroll indicator. Cheap: about 200
 * lines with no runtime dependencies.
 */

const SCALE = 4; // pixels of source rendered per minimap pixel horizontally
const LINE_HEIGHT = 3; // minimap pixels per line
const WIDTH = 90; // minimap column width in pixels
const MAX_LINES = 4000; // hard ceiling; a huge file paints its first N lines

interface Palette {
  readonly bg: string;
  readonly ink: string;
  readonly viewport: string;
  readonly viewportBorder: string;
}

function readPalette(el: HTMLElement): Palette {
  const styles = getComputedStyle(el);
  return {
    bg: styles.getPropertyValue('--bg').trim() || '#0e0e10',
    ink: styles.getPropertyValue('--fg').trim() || '#d0d0d5',
    viewport: styles.getPropertyValue('--accent-soft').trim() || 'rgba(120, 170, 255, 0.18)',
    viewportBorder: styles.getPropertyValue('--accent').trim() || 'rgba(120, 170, 255, 0.5)',
  };
}

export function minimap(): Extension {
  return ViewPlugin.fromClass(
    class Minimap {
      readonly dom: HTMLDivElement;
      readonly canvas: HTMLCanvasElement;
      readonly viewport: HTMLDivElement;
      readonly view: EditorView;
      #palette: Palette;
      #dragging = false;

      constructor(view: EditorView) {
        this.view = view;
        this.dom = document.createElement('div');
        this.dom.className = 'cm-minimap';
        this.canvas = document.createElement('canvas');
        this.canvas.className = 'cm-minimap-canvas';
        this.viewport = document.createElement('div');
        this.viewport.className = 'cm-minimap-viewport';
        this.dom.append(this.canvas, this.viewport);

        // Insert into the editor DOM as a sibling of the scroller so it aligns
        // to the right edge but does not scroll with content.
        view.scrollDOM.parentElement?.append(this.dom);
        this.#palette = readPalette(view.dom);

        this.dom.addEventListener('mousedown', this.#onMouseDown);
        window.addEventListener('mousemove', this.#onMouseMove);
        window.addEventListener('mouseup', this.#onMouseUp);
        view.scrollDOM.addEventListener('scroll', this.#syncOverlay);

        this.#render();
      }

      update(u: ViewUpdate): void {
        if (u.docChanged || u.viewportChanged || u.geometryChanged) this.#render();
      }

      destroy(): void {
        this.dom.removeEventListener('mousedown', this.#onMouseDown);
        window.removeEventListener('mousemove', this.#onMouseMove);
        window.removeEventListener('mouseup', this.#onMouseUp);
        this.view.scrollDOM.removeEventListener('scroll', this.#syncOverlay);
        this.dom.remove();
      }

      #render = (): void => {
        const doc = this.view.state.doc;
        const totalLines = Math.min(doc.lines, MAX_LINES);
        const dpr = window.devicePixelRatio || 1;
        const cssHeight = this.view.scrollDOM.clientHeight;
        const cssWidth = WIDTH;

        this.canvas.style.width = `${String(cssWidth)}px`;
        this.canvas.style.height = `${String(cssHeight)}px`;
        this.canvas.width = Math.floor(cssWidth * dpr);
        this.canvas.height = Math.floor(cssHeight * dpr);

        const ctx = this.canvas.getContext('2d');
        if (ctx === null) return;
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cssWidth, cssHeight);

        // Which slice of the document to draw. If the file is longer than the
        // minimap can show at LINE_HEIGHT per line, we let the minimap scroll
        // in lockstep with the main viewport — the reader still sees ±viewport
        // context above and below.
        const linesVisible = Math.floor(cssHeight / LINE_HEIGHT);
        const scroll = this.view.scrollDOM.scrollTop;
        const scrollHeight = this.view.scrollDOM.scrollHeight;
        const startLine =
          totalLines <= linesVisible
            ? 1
            : Math.max(1, Math.floor((scroll / scrollHeight) * totalLines) - linesVisible / 2);
        const endLine = Math.min(totalLines, startLine + linesVisible);

        ctx.fillStyle = this.#palette.ink;
        for (let n = startLine; n <= endLine; n += 1) {
          const line = doc.line(n);
          const text = line.text;
          const y = (n - startLine) * LINE_HEIGHT;
          // Paint runs of non-space characters as small blocks. Cheaper than
          // token colouring and reads as text shape.
          let runStart: number | null = null;
          for (let i = 0; i < text.length; i += 1) {
            const ch = text.charCodeAt(i);
            const isInk = ch !== 32 && ch !== 9;
            if (isInk && runStart === null) runStart = i;
            if ((!isInk || i === text.length - 1) && runStart !== null) {
              const runEnd = isInk ? i + 1 : i;
              const x = Math.floor(runStart / SCALE);
              const w = Math.max(1, Math.floor((runEnd - runStart) / SCALE));
              if (x < cssWidth) {
                ctx.fillRect(x, y, Math.min(w, cssWidth - x), Math.max(1, LINE_HEIGHT - 1));
              }
              runStart = null;
            }
          }
        }

        this.#syncOverlay();
      };

      #syncOverlay = (): void => {
        const scrollTop = this.view.scrollDOM.scrollTop;
        const scrollHeight = this.view.scrollDOM.scrollHeight;
        const clientHeight = this.view.scrollDOM.clientHeight;
        if (scrollHeight <= 0) return;

        const canvasH = this.canvas.clientHeight;
        const topFrac = scrollTop / scrollHeight;
        const heightFrac = clientHeight / scrollHeight;
        const y = Math.floor(topFrac * canvasH);
        const h = Math.max(24, Math.floor(heightFrac * canvasH));
        this.viewport.style.top = `${String(y)}px`;
        this.viewport.style.height = `${String(h)}px`;
        this.viewport.style.background = this.#palette.viewport;
        this.viewport.style.borderTop = `1px solid ${this.#palette.viewportBorder}`;
        this.viewport.style.borderBottom = `1px solid ${this.#palette.viewportBorder}`;
      };

      #onMouseDown = (e: MouseEvent): void => {
        this.#dragging = true;
        this.#scrollToMinimapY(e);
      };

      #onMouseMove = (e: MouseEvent): void => {
        if (!this.#dragging) return;
        this.#scrollToMinimapY(e);
      };

      #onMouseUp = (): void => {
        this.#dragging = false;
      };

      #scrollToMinimapY = (e: MouseEvent): void => {
        const rect = this.canvas.getBoundingClientRect();
        const y = e.clientY - rect.top;
        const frac = Math.max(0, Math.min(1, y / rect.height));
        const scrollHeight = this.view.scrollDOM.scrollHeight;
        this.view.scrollDOM.scrollTop = frac * scrollHeight - this.view.scrollDOM.clientHeight / 2;
      };
    },
  );
}
