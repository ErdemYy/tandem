import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder,
  rectangularSelection,
} from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

import type { Patch, SequenceDoc } from '@tandem/crdt';
import type { AwarenessStateV2 } from '@tandem/protocol';

import type { Me } from '../api/client.js';
import { applyRemotePatches, collab, setEditable } from '../editor/collab.js';
import { minimap } from '../editor/minimap.js';
import {
  colorFor,
  refsToSelection,
  selectionToRefs,
  type PeerCursor,
} from '../presence/anchors.js';
import { peerCursors, showPeerCursors } from '../presence/cursors.js';
import {
  commentHighlights,
  highlightComment,
  showCommentRanges,
  type CommentRange,
} from './comments/highlights.js';
import type { Workspace } from './workspace.js';

/**
 * CodeMirror mount for one file inside a workspace.
 *
 * Bound to the `SequenceDoc` the workspace holds for `fileId`, not a copy of it — so
 * remote patches the parent hands us can be applied through `EditorView.dispatch`
 * with a "remote" annotation, and the change loop stays closed.
 *
 * The parent subscribes to the workspace's `onFileChange` once; when patches arrive
 * for this file it calls `applyPatches` through the imperative handle. When a fresh
 * `file.snapshot` lands (empty patch list from the workspace), the parent bumps
 * `snapshotKey`, which tears the view down and rebuilds it from the new doc.
 */

export interface WorkspaceEditorProps {
  readonly workspace: Workspace;
  readonly fileId: string;
  /** Bumped whenever a new snapshot for `fileId` replaced the doc in the workspace. */
  readonly snapshotKey: number;
  readonly language: string | null;
  readonly canEdit: boolean;
  readonly me: Me;
  readonly peers: ReadonlyMap<string, AwarenessStateV2>;
  /**
   * Called after every selection or document change with the primary caret's
   * 1-indexed line and column. Undefined when the editor has just torn down.
   * Used by the status bar for the classic "Ln 3, Col 12" indicator.
   */
  readonly onCaretMove?: (position: { line: number; column: number } | null) => void;
}

export interface WorkspaceEditorHandle {
  /** Apply already-arrived remote patches to the visible text. */
  applyPatches(patches: readonly Patch[]): void;
  /** Focus the editor — used after a tab click or command-palette selection. */
  focus(): void;
  /** Read the current selection range from the view; `null` when there is nothing to read. */
  getSelection(): { from: number; to: number } | null;
  /** Read the current file's text — the commenter needs it to store the quote. */
  getText(): string | null;
  /**
   * Move the caret to `range` and scroll it into view. Used when the reader clicks
   * "Show" on a comment.
   */
  jumpTo(range: { from: number; to: number }): void;
  /** Update the ranges drawn under commented text. */
  showRanges(ranges: readonly CommentRange[]): void;
  /** Highlight one comment's range as active, or clear the highlight (`null`). */
  highlight(commentId: string | null): void;
}

const languageCompartment = new Compartment();

export const WorkspaceEditor = forwardRef<WorkspaceEditorHandle, WorkspaceEditorProps>(
  function WorkspaceEditor(
    { workspace, fileId, snapshotKey, language, canEdit, me, peers, onCaretMove },
    ref,
  ): React.ReactElement {
    const host = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const docRef = useRef<SequenceDoc | null>(null);
    // The updateListener captures the callback once on view construction, so
    // keep a ref the listener reads through — that way a caller passing a
    // fresh closure per render doesn't tear the editor down.
    const onCaretMoveRef = useRef<WorkspaceEditorProps['onCaretMove']>(onCaretMove);
    useEffect(() => {
      onCaretMoveRef.current = onCaretMove;
    }, [onCaretMove]);

    useImperativeHandle(
      ref,
      () => ({
        applyPatches: (patches) => {
          const view = viewRef.current;
          if (view === null) return;
          applyRemotePatches(view, patches);
        },
        focus: () => {
          viewRef.current?.focus();
        },
        getSelection: () => {
          const view = viewRef.current;
          if (view === null) return null;
          const { from, to } = view.state.selection.main;
          return { from, to };
        },
        getText: () => {
          const view = viewRef.current;
          return view === null ? null : view.state.doc.toString();
        },
        jumpTo: (range) => {
          const view = viewRef.current;
          if (view === null) return;
          view.dispatch({
            selection: { anchor: range.from, head: range.to },
            scrollIntoView: true,
          });
          view.focus();
        },
        showRanges: (ranges) => {
          const view = viewRef.current;
          if (view === null) return;
          showCommentRanges(view, ranges);
        },
        highlight: (commentId) => {
          const view = viewRef.current;
          if (view === null) return;
          highlightComment(view, commentId);
        },
      }),
      [],
    );

    useEffect(() => {
      const container = host.current;
      if (container === null) return;
      const doc = workspace.docFor(fileId);
      if (doc === null) return;

      const view = new EditorView({
        parent: container,
        state: EditorState.create({
          doc: doc.toString(),
          extensions: [
            // Gutter and viewport chrome — the "this is a code editor" look.
            lineNumbers(),
            highlightActiveLineGutter(),
            foldGutter(),
            highlightActiveLine(),
            highlightSelectionMatches(),
            highlightSpecialChars(),
            drawSelection(),
            dropCursor(),
            rectangularSelection(),

            // Language behaviour: colored tokens, auto-indent on newline, matched
            // brackets and bracket close, single-line completion popup.
            syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
            bracketMatching(),
            closeBrackets(),
            indentOnInput(),
            autocompletion(),
            search({ top: true }),

            placeholder('Empty file — start typing.'),
            EditorView.contentAttributes.of({ 'aria-label': 'File contents' }),
            // Emit primary-caret position after any selection or doc change.
            // 1-indexed to match every editor status bar the reader has seen.
            EditorView.updateListener.of((update) => {
              if (!update.selectionSet && !update.docChanged) return;
              const cb = onCaretMoveRef.current;
              if (cb === undefined) return;
              const head = update.state.selection.main.head;
              const line = update.state.doc.lineAt(head);
              cb({ line: line.number, column: head - line.from + 1 });
            }),
            history(),
            keymap.of([
              ...closeBracketsKeymap,
              ...defaultKeymap,
              ...historyKeymap,
              ...searchKeymap,
              ...foldKeymap,
              indentWithTab,
            ]),
            // The language pack is loaded on demand — the compartment starts on the
            // synchronous cache lookup, and the effect below reconfigures it once the
            // dynamic import resolves. First-render text is uncoloured for a frame or
            // two on the initial visit and instant on later ones.
            languageCompartment.of(cachedLanguageExtension(language)),
            EditorView.lineWrapping,
            minimap(),
            peerCursors(),
            commentHighlights(),
            collab({
              doc,
              onLocalUpdate: (update) => {
                workspace.sendLocalUpdate(fileId, update);
              },
              onSelection: (selection) => {
                workspace.sendAwareness({
                  user: { name: me.displayName, color: colorFor(me.id) },
                  fileId,
                  cursor: selectionToRefs(doc, selection),
                });
              },
            }),
          ],
        }),
      });
      viewRef.current = view;
      docRef.current = doc;
      setEditable(view, canEdit);

      // Prime the status bar with the initial caret position — the listener
      // fires only on actual updates, so mount is a special case.
      const initialHead = view.state.selection.main.head;
      const initialLine = view.state.doc.lineAt(initialHead);
      onCaretMoveRef.current?.({
        line: initialLine.number,
        column: initialHead - initialLine.from + 1,
      });

      return () => {
        view.destroy();
        viewRef.current = null;
        docRef.current = null;
        // Peers see us step away from this file. `null` clears the cursor without
        // leaving the workspace.
        workspace.sendAwareness(null);
        onCaretMoveRef.current?.(null);
      };
      // snapshotKey remounts on a fresh snapshot; fileId on file switch.
    }, [workspace, fileId, snapshotKey, me.displayName, me.id, language, canEdit]);

    // Draw peer cursors when the peers set changes. Peers looking at a different file
    // are filtered out so their cursors never appear in the wrong buffer.
    useEffect(() => {
      const view = viewRef.current;
      const doc = docRef.current;
      if (view === null || doc === null) return;

      const cursors: PeerCursor[] = [];
      for (const [clientId, state] of peers) {
        if (clientId === workspace.clientId) continue;
        if (state.fileId !== fileId) continue;
        const selection = refsToSelection(doc, state.cursor);
        if (selection === null) continue;
        cursors.push({
          clientId,
          name: state.user.name,
          color: state.user.color,
          selection,
        });
      }
      cursors.sort((a, b) => (a.clientId < b.clientId ? -1 : 1));
      showPeerCursors(view, cursors);
    }, [peers, fileId, snapshotKey, workspace]);

    useEffect(() => {
      const view = viewRef.current;
      if (view === null) return;
      setEditable(view, canEdit);
    }, [canEdit]);

    useEffect(() => {
      const view = viewRef.current;
      if (view === null) return;
      let cancelled = false;
      // Apply the cached pack synchronously if we have it, so switching back to a
      // file whose language was loaded earlier is not gated on a microtask.
      const immediate = cachedLanguageExtension(language);
      view.dispatch({ effects: languageCompartment.reconfigure(immediate) });
      // If the pack has not been fetched yet, kick off the import and apply the
      // result unless the user has moved to a different language in the meantime.
      if (language !== null && !languageCache.has(language)) {
        void loadLanguageExtension(language).then((ext) => {
          if (cancelled) return;
          const v = viewRef.current;
          if (v === null) return;
          v.dispatch({ effects: languageCompartment.reconfigure(ext) });
        });
      }
      return () => {
        cancelled = true;
      };
    }, [language]);

    return <div ref={host} className="ws-editor" data-testid="ws-editor" />;
  },
);

// Language packs are code-split by extension: bundling every one of them into the
// workspace chunk made it >800 kB, and most files touch only one pack per session.
// `paths.ts:languageFromPath` produces these identifiers from file extensions, and
// anything else falls through to plain text — a language we do not recognise is
// still fully editable, just uncoloured.
const languageLoaders: Record<string, () => Promise<Extension>> = {
  markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  md: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  // The `javascript` pack recognises both — passing both flags gets TSX parsing
  // (JSX inside a `.tsx` file) without a second dependency.
  typescript: () =>
    import('@codemirror/lang-javascript').then((m) =>
      m.javascript({ typescript: true, jsx: true }),
    ),
  javascript: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  json: () => import('@codemirror/lang-json').then((m) => m.json()),
  css: () => import('@codemirror/lang-css').then((m) => m.css()),
  html: () => import('@codemirror/lang-html').then((m) => m.html()),
};

// Module-scope caches. Packs are pure factory outputs with no per-editor state, so
// sharing the resolved Extension across every editor instance is safe and lets tab
// switches inside one session skip the network round trip after the first hit.
const languageCache = new Map<string, Extension>();
const languageInflight = new Map<string, Promise<Extension>>();

function cachedLanguageExtension(language: string | null): Extension {
  if (language === null) return [];
  return languageCache.get(language) ?? [];
}

function loadLanguageExtension(language: string): Promise<Extension> {
  const cached = languageCache.get(language);
  if (cached !== undefined) return Promise.resolve(cached);
  const inflight = languageInflight.get(language);
  if (inflight !== undefined) return inflight;
  const loader = languageLoaders[language];
  if (loader === undefined) return Promise.resolve([]);
  const p = loader().then((ext) => {
    languageCache.set(language, ext);
    languageInflight.delete(language);
    return ext;
  });
  languageInflight.set(language, p);
  return p;
}
