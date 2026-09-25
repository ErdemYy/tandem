import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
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
    { workspace, fileId, snapshotKey, language, canEdit, me, peers },
    ref,
  ): React.ReactElement {
    const host = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const docRef = useRef<SequenceDoc | null>(null);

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
            history(),
            keymap.of([
              ...closeBracketsKeymap,
              ...defaultKeymap,
              ...historyKeymap,
              ...searchKeymap,
              ...foldKeymap,
              indentWithTab,
            ]),
            languageCompartment.of(languageExtension(language)),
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

      return () => {
        view.destroy();
        viewRef.current = null;
        docRef.current = null;
        // Peers see us step away from this file. `null` clears the cursor without
        // leaving the workspace.
        workspace.sendAwareness(null);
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
      view.dispatch({
        effects: languageCompartment.reconfigure(languageExtension(language)),
      });
    }, [language]);

    return <div ref={host} className="ws-editor" data-testid="ws-editor" />;
  },
);

function languageExtension(language: string | null): Extension {
  // The set of syntax packs we bundle. `paths.ts:languageFromPath` produces these
  // identifiers from file extensions, and anything else falls through to plain
  // text — a language we do not recognise is still fully editable, just uncoloured.
  switch (language) {
    case 'markdown':
    case 'md':
      return markdown();
    case 'typescript':
      // The `javascript` pack recognises both — passing both flags gets TSX
      // parsing (JSX inside a `.tsx` file) without a second dependency.
      return javascript({ typescript: true, jsx: true });
    case 'javascript':
      return javascript({ jsx: true });
    case 'json':
      return json();
    case 'css':
      return css();
    case 'html':
      return html();
    default:
      return [];
  }
}
