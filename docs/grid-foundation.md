# Grid foundation

The production Bases view and the inbox test fixture mount the same `Grid`. The plugin ID is `nosygrid` and the registered view type is `manual-order-table`.

## Ownership

| Component | Responsibility |
| --- | --- |
| `src/grid/grid.ts` | Owns the mounted DOM, selection, keyboard navigation, editors, clipboard ranges, grouping, boards and incremental cell updates. Disposing a grid unsubscribes it and removes its UI. |
| `src/grid/contracts.ts` | Defines dataset identity, revisions, result scope, typed cells, columns and source operations. An absent cell has `exists: false`. A present cell can contain null, empty text, an empty list or another typed value. |
| `src/grid/view-state.ts` | Reads and saves layout settings for one mount. A host can supply view-local ordering here. |
| `src/adapters/bases/` | Connects native results, grouping, links, property types, summaries and file writes. The adapter maps stable mounted row IDs to the current file paths used in saved settings. |
| `tests/fixtures/memory-source.ts` | Supplies non-file inbox records, editable subjects, row-specific permissions, computed columns and an update subscription. Run `node --test tests/grid.test.mjs` to exercise the mount. |

Bases owns query evaluation and native summary evaluation. Its complete result is the configured Base result, including its filters and limit. A windowed source supplies `scope.kind = 'window'` and may supply a total and continuation. The grid labels the window and disables source ordering, group moves and whole-result summaries for it.

Bases serializes concurrent writes to the vault and shares temporary metadata overlays. Each mounted view owns its edit and reorder receipts. The command palette routes undo to the active grid in the current view. Native links and editor suggestions are adapter extensions.

## Validation

The clean baseline matched upstream main at `d9ac394`. All 314 baseline tests passed, including both browser tests. The initial sandboxed run could not launch Edge. Rerunning with browser-launch permission resolved that environment failure.

| Final check | Result |
| --- | --- |
| `npm run lint` | Passed |
| `npm run typecheck` | Passed, including the typed in-memory fixture |
| `npm test` | 324 passed, 0 failed, 0 skipped |
| Browser tests within that total | 2 passed in headless Edge, 0 skipped |
| `npm run build` | Passed |
| `npm run check:release` | Passed for 0.31.0 |
| `git diff --check` | Passed |

The regression suite covers incremental edits, paste rollback, both ordering modes, group moves, primary stacks, summaries and reopening saved views. New checks cover cross-view undo ownership, stable identity across rename and reopening a saved board without a settings write. The inbox tests also inspect the bundle dependency graph and exercise schema changes, late updates and disposal.

### User verification in Obsidian

Hands-on verification of the built plugin is pending. Use the files in `dist/` with a copy of an existing saved Base.

1. Reopen a saved board. Check column labels, colors, hidden values, row heights, group widths and primary stacks. Reopen it again and compare its saved settings.
2. Edit a cell and paste a rectangle containing text and numbers. Undo the paste, follow a note link and rename a row with a saved height.
3. Move a row with **Note property** ordering and observe the rank in the note. Repeat with **Base view** ordering and inspect the saved Base ranks.
4. Move rows across groups, rearrange a primary stack and reopen the Base. Check group and total summaries, including a saved custom summary.
5. Open a second grid. Confirm that its Undo buttons reflect its own changes.

## Attaching CSV in step 2

Implement `GridSource` around the parsed CSV dataset. Give records stable IDs that survive reordering and use column IDs independent of display labels. Return the schema and current rows from `snapshot()`, return typed cells from `value()`, and notify subscribers after a data or schema revision. Start with read-only capabilities. Enable editing or paste once the CSV adapter can validate and persist those operations.

A standalone host can construct `new Grid(container, source, viewState)` using its own layout store and call `grid.dispose()` when it closes. The current renderer uses Obsidian DOM and UI utilities. The inbox harness demonstrates the source boundary inside that UI environment. CSV loading, a production standalone host, NosyMail and a public registration API remain future work.
