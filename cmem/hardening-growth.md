# Hardening: work and memory by module size

The release review of 4.3.0 (2026-12-23) looked for input whose cost grows with the square of its
size. Seven places in the optimizer, each fixed with the output unchanged (59,000 outputs compared
byte for byte with the code before: 421 compiler programs, the core spec modules). Tests:
`tests/binaryen-ts/passes/hardening_4_3_0.test.ts` (CPU bounds; each fails without its fix).

| Where | What grew | Now |
|---|---|---|
| `optimizeFunctions` (pass.ts) for dae-optimizing, simplify-globals-optimizing | every function optimized again each round | the changed ones alone, on a view of the module |
| SimplifyGlobals `removeUnneededWrites` | one global of a chain a round | the whole chain in one round |
| OnceReduction | every function again for each call of the longest chain | callees first, then a worklist of callers; `MAX_KNOWN_WRITES` |
| CodePushing | the statements after each `if`, read for each | counted once |
| MergeBlocks `_lift` | the walk began again after each block lifted | one walk, effects merged when asked for |
| ConstraintAnalysis | every block held its own copy of every fact | sets shared until changed; `MAX_FACTS`, past it the pass leaves the function |
| `cfg.ts`, `cfg-walker.ts` | an edge from every throwing call to every catch | one dispatch block for each `try` |

| both readers' stack (ir/placeholders.ts) | no limit on absent operands; each statement walked every waiting value | `FREE_PLACEHOLDERS` + size; `commitPending` |
| CodePushing `optimizeSegment` | every set before a branch, for each branch it passes | `MAX_PUSHED_BACK` |
| CodeFolding `foldBranchTails`, `…Values` | a walk for each block in a loop or named block, or ending in a block | only a list a tail went to waits for the next walk |

Also: SimplifyLocals held every set's effects to the end of the function (50 KB a statement at -O4);
CodeFolding stopped after 1,000 folds, or nested a flat function past the limit; SimplifyGlobals
`preferEarlierImports` never ended on an INVALID module whose global names itself (spec
`global/global.17.wasm`): now a global may only stand for an earlier one.

## Rules
- A count read from the input (`array.new_fixed`, a type's results used by a two-byte call) buys memory
  only from a budget for the whole module: a cap on one instruction does not bound many.
- A loop "until nothing changes" that does one thing a round costs a round for each thing: find all
  of a round's work in one walk, or keep a worklist.
- After a change to one function, only that function is optimized again.
- What a pass holds for each statement is let go when nothing can ask for it again.
- A cap (`MAX_…`) leaves the code as it was, still correct; it never refuses the module.
- A speed fix is proved by the same bytes before and after, not by the tests alone.
