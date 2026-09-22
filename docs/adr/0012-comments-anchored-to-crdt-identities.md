# ADR-0012: Comments anchored to CRDT identities

- **Status:** accepted
- **Date:** 2026-09-22
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md), [ADR-0011](0011-tombstone-collection.md)

## Context

A comment is about particular words. In a document several people are editing at once,
"particular words" cannot mean an offset: somebody typing a paragraph above would slide
every comment down the page, and somebody deleting one would leave them pointing at
whatever moved into the gap.

The CRDT already solves this for cursors. Every character has an identity, and
`indexOf(id, assoc)` answers where that identity currently sits — which is how a
collaborator's caret stays on its character while the text moves around it.

## Decision

**Anchor each comment to a pair of `OpRef`s, store the quoted text with it, and show it
as outdated when the anchor stops resolving.**

### The two ends lean in opposite directions

The start anchors to the _front_ of the selection's first character and the end to the
_back_ of its last (`assoc: 1` and `assoc: -1`). Anchoring both the same way makes a
comment swallow whatever is typed against one of its boundaries, so a note about one word
ends up highlighting the sentence a colleague wrote next to it. That is not hypothetical:
the first implementation was off by one in exactly this way and drew its highlight over
`uick`.

### Outdated rather than broken

An anchor stops resolving when its characters are deleted, and stops resolving for good
once they are collected ([ADR-0011](0011-tombstone-collection.md)). The comment is then
shown with the text it was written about, marked outdated, and it keeps its thread.

The alternative — teaching the collector to spare commented ranges — was rejected. It
would make the CRDT's collection rule depend on a product feature, and a heavily
commented document would never compact. And it solves less than it appears to: a comment
about deleted text is already orphaned in the sense that matters, whether or not the
characters happen to still be in memory. Collection only makes that permanent.

This is why `quoted` is stored. Without it an outdated comment is a remark about nothing.

### Over HTTP, not over the editing socket

Comments are created and read through REST and refreshed while the panel is open. A
comment arriving two seconds late is a different thing from a keystroke arriving two
seconds late, and keeping them off the wire protocol keeps the surface that has to be
versioned, broadcast across three instances and tested under chaos exactly as small as it
already was.

If live comments become worth it later, the cluster bus is already there and the message
would be one more kind on the same channel.

### Who may do what

| action  | who                         |
| ------- | --------------------------- |
| read    | any member                  |
| comment | any member, **viewers too** |
| resolve | any member                  |
| delete  | the author, or the owner    |

A viewer commenting is not an oversight. Read access to a draft is usually given so the
reader can say something about it, and the socket refuses their edits regardless — that
guarantee lives on the server, not in the UI.

Deleting is narrower than editing on purpose: a comment is somebody's words, and an
editor who may rewrite the whole document still may not remove them.

### A consequence that changed the editor

Viewers were given `EditorView.editable.of(false)` as well as `EditorState.readOnly`. The
second blocks modifications; the first makes the content `contenteditable=false`, which
removes the caret — and with it the ability to select text with the keyboard at all.

So a viewer could not select, and therefore could not comment. Nor could a keyboard user
read carefully. `editable(false)` is gone; `readOnly` does the blocking, and the server
refuses a viewer's edits in any case. The end-to-end test that a viewer cannot type still
passes, which is what made the change safe to make.

## Consequences

- **A comment survives editing around it.** Checked by driving the real editor: a comment
  on "brown" is still on "brown" after a sentence is typed above it, and still on "brown"
  after a word is typed against its right edge.
- **A new table, no protocol change.** `comments` holds the body, the anchor as JSON, the
  quote and the resolution state. The wire format is untouched.
- **The quote is bounded** at 2,000 characters, on the client and again on the server, so
  a comment on a large selection does not quietly become a copy of the document.
- **Refreshing is polling.** Four seconds while the panel is open, nothing while it is
  closed. It is the crudest part of this and the easiest to replace.
- **Resolved comments are hidden, not deleted.** Reopening restores them; only an explicit
  delete removes anything.
