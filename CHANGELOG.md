# Changelog

## Unreleased

Entries marked **Output change** alter emitted bytes, printed text or the optimizer's pass order.

- **4.3.0 is the last version published to JSR and the last tested on Deno.** Later versions are
  published to npm only, as `@synapticforge1/binaryang`, and tested on Node, Bun and browsers
  (README, "Moving to npm only").
- **Bun 1.5.0 is the minimum Bun** (it was 1.4.4). Nothing known fails on 1.4.4 or 1.4.5; the floor
  is the latest Bun release the project tests on (README, "Runtime support").
- The opcode definitions (`./definitions`, D1) state that `encoding` is each entry's unique key and
  `name` is not unique (`select` names two). Data version 1.0.2: the rule's text only, no entry
  changed.
- The `@license` tag in files derived from wabt or binaryen (and in their type declarations) says
  Apache-2.0, as their headers and NOTICE.md do; it said MIT. The package's own licence is unchanged.
- An error the library or the CLI reports in place of another (a file that cannot be opened, nesting
  too deep for the optimizer, a `wabt-compat` failure) now carries the original as `cause`. The
  messages are unchanged.
- **Fixed: the optimizer refused some flat code as nested too deep.** Two places in a function
  ending in the same few thousand statements before an `unreachable` or a `return` stopped
  `--code-folding` with "the module nests deeper than this tool can follow" (from about 4,000
  statements at `-Oz` on Node, more on Bun), though nothing in it nests. And 250 or more pairs of
  paths with equal endings in one function stopped it with "the module nests deeper than 256
  levels": it now folds as many as fit.
- **Output change. `--code-folding` folds every place it can in a long function.** It stopped after
  1,000 rounds of one place each. Nothing in the benchmark modules or the corpus changes.
- **Fixed: a few bytes could use up all memory, and a small valid module minutes of time.**
  `array.new_fixed` with a large count after an `unreachable` took memory for each operand that is
  not there: a count of 1,000,000, in 30 bytes, about 1 GB. And every statement cost time for each
  result of a call still waiting on the stack: 42 KB of a valid module took 26 s to read. A module
  may now ask for 100,000 such values and one for each of its bytes (README, "Limits on untrusted
  input"); more is an error. Through 4.2.0.
- **Output change. Code that can never run is removed before the first pass, and again after
  each `--inlining`**, whichever passes run: what follows a `br`, a `return`, a throw or a trap in the same block, and an instruction one
  of whose operands is such a one. Compilers write none of it, but other passes
  leave some behind.
- **Output change. `--vacuum` (and every `-O` level, which runs it) removes what follows a `br`, a
  `return`, a throw or a trap in a list**, as upstream's does. Some reached the output, and it kept
  the passes of the next round from their work. Thirteen corpus modules get smaller at `-O1`.
- **Output change. Fixed: `-O2` and above, `-Os`, `-Oz`, `--flatten`, `--inlining` and
  `--remove-unused-brs` could write an invalid module, or refuse a valid one,** for code only a
  stack machine writes: code after a `return`, a branch or a tail call, a `br_if` whose value an
  earlier statement left, a call that takes one of the two results of another. In 4.2.0 too, which
  also refused some valid code after a `return_call` ("select consumes 3 value(s)").
- **Output change. Fixed: every `-O` level could write a module that computes a wrong value, or an
  invalid one, for code that leaves values on the stack.** A computation that took both its operands
  from the stack, as the second argument of a call, took the first argument's value too. After a
  legacy `try … delegate` of two results, one of them was lost. A `br_on_null` or its like whose
  carried values a later instruction used gave an invalid module, and an `if` with a parameter after
  an `unreachable` ended in an error ("cannot encode value type: unreachable"). Through 4.2.0.
- **Fixed: in text, a function that names its type before the type is defined, and does not repeat
  its parameters, gave its locals the parameters' indices.** `(func (type $t) (local $y i32) …)`
  before `(type $t (func (param i32)))` read `$y` as the parameter: a valid module that did
  something else. The same for a function that names by number a type only another function's (or a
  block's, a tag's, a `call_indirect`'s) inline signature makes. Through 4.2.0.
- **Fixed: flat text was refused as nested too deep** when hundreds of blocks of a named type without
  results (`(block (type $v) …)`, `$v` a `(func)`) stood between instructions that take operands: each
  was read as an operand of the next. Through 4.2.0.
- **Fixed: invalid modules that were read as valid ones.** In a binary: a `delegate` after a `catch`
  (the handler was read as the body, and the body lost), a block type that is a negative number of
  several bytes, `array.new_data` or `array.init_data` with no data count section. In both forms:
  `array.init_data` of a data segment that is not there, and a shared table ("tables may not be
  shared", as wabt). A block type or heap type whose number never ends is a decode error, where it
  was "internal decode error". Through 4.2.0.
- **Fixed: after a `try … delegate`, the validator looked up every label one level too deep**, so
  `wat2wasm` and `wasm-validate` refused valid modules ("rethrow depth 1 does not name a catch
  block") and took some invalid ones. Through 4.2.0.
- **Fixed: a `name` section that gives many items one name was read in time by the square**: 40,000
  functions named alike, 344 KB, took 43 s. The names given are the same. Through 4.2.0.
- **Fixed: a `binaryang.text-form` section that does not fit its module could make `wasm2wat` leave
  instructions out** (one that folds a `block` or `loop` around the instructions before it). Such a
  function is printed as if the section were not there.
- **Fixed: `wasm2wat` printed the wrong label after a `try … delegate`** in a function with named
  labels (`--generate-names`, or names from the text): every label after it was one level off, so
  `br 1` came out as the name of the label at depth 0 and read back as another branch. Through 4.2.0.
- **Fixed: more invalid text and binaries are refused**: a supertype declared at or after its
  subtype ("invalid supertype"), and a table or element segment whose type is no reference type
  (`(table 1 i32)`, which `wat2wasm` wrote). `wat2wasm` also refuses text whose binary would be over
  the limit on operand placeholders; it wrote a file this library then refused to read. Through 4.2.0.
- **Fixed: `--generate-names` on many imports of one name took time by the square** (20,000: 41 s).
- **Output change. `wat2wasm` writes the `linking` and `reloc.*` sections of `(@reloc)` text before
  the `name` section** (wasm-ld's order); they were last. `wasm2wat`'s text of such a module now
  assembles to the same bytes.
- **Fixed: a branch hint could be written on another instruction.** In text, a hint before a folded
  `if` or `br_if` whose value a later instruction takes (`(@metadata.code.branch_hint "\01") (if
  (result i32) …) drop`) was recorded at the instruction that takes the value: on another branch,
  or on an instruction `wasm-validate` then refused. It is recorded at its own instruction.
  Through 4.2.0.
- `wat2wasm` refuses a branch hint on an instruction that is not an `if` or a `br_if` when it
  validates (the CLI's default), as `wasm-validate` does; it wrote the file. With `--no-check` it
  is written as before.
- A code-metadata annotation may stand among a folded instruction's children and before `(then`
  (`(drop (i32.const 1) (@metadata.code.branch_hint "\01") (br_if 0 (local.get 0)))`), and a
  `(@reloc)` mark before `(then`: both were refused as malformed.
- **Fixed: `wasm-validate` accepted a branch hint section that names an offset twice or out of
  order**, or holds a hint longer than the section or bytes after the last one, and `wat2wasm` wrote
  one for two hints on one instruction when one stood before a folded branch and one after its last
  child. All are refused. Through 4.2.0.
- **Fixed: thousands of code-metadata annotations on one instruction took time by the square**
  (20,000: 8 s).
- **Fixed: more folded text lost its written form on a round trip.** A folded instruction whose
  child takes a value from outside the parentheses (`(i32.const 1) (i32.const 2) (drop (drop))`),
  one with a `br_if` among its children, items without a value before `(then`, a folded branch
  with a child that leaves no value or with more children than it carries (`(br 0 (i32.const 1)
  (nop))`), a `v128.load*_lane` whose value the next instruction takes, and a
  `br_on_null` to a label with values followed by the instruction that takes its reference:
  `wasm2wat` printed them folded another way. The bytes of the code were right. Through 4.2.0.
- **Fixed: a folded instruction that holds an instruction without a value after an operand**,
  `(i32.eqz (i32.const 1) (call $void))`, **is printed by `wasm2wat` as it was written.** It came
  back in the plain form. The code bytes are the same. Through 4.2.0.
- **Fixed: `wasm2wat --no-check` ended in a stack trace** on an invalid module whose table
  initializer is not one constant expression; it is an error of the input now. Through 4.2.0.
- **Fixed: text with a wrong type use is refused.** A tag whose inline parameters differ from the type
  it names, a tag that names a struct or array type (when validating) and a block that names an unknown type were
  accepted, each with a type the text did not say. Through 4.2.0.
- **The results of a module's functions, and the parameters of its tags, have the limit its locals
  have** (README, "Limits on untrusted input"): 500 KB of functions of one type gave 405 MB of text.
  `wat2wasm` refuses text whose binary would be over the locals' limit; it wrote a file this library
  then refused to read. The optimizer refuses a module whose branches carry more than 250,000 values
  that earlier instructions left on the stack.
- **Text with many imports, or many uses of named types, is read in time that grows with its size**,
  not with its square: 80,000 imports and functions took 26 s, now 2.5 s.
- **A function type may have 1,000 parameters and 1,000 results, a struct 10,000 fields**, as in the
  engines; more is refused, in text and binary. Parameters now count toward the locals a module may
  have. An 11 KB module of functions with 5,000 parameters each took 923 MB to read, and one of
  45 KB ended in an uncaught error. Reading many calls beside many imports, and validating many
  `struct.new_default` of a large struct or a `br_table` with many entries that carry values, now
  takes time that grows with the module, not with its square.
- **Fixed: the text format takes no sign on a limit or a page size, and `array.new_fixed` needs its
  count** ("expected a natural number"). `(memory +1)` was read as `(memory 1)`; a count that was
  missing, signed or too large was ignored and made up from what stood before. Through 4.2.0.
- **`--code-pushing` looks at most 500 statements back from a branch.** Thousands of sets before
  thousands of branches took time by the square. Nothing in the corpus changes.
- **Fixed: work and memory that grew with the square of a function's or module's size** in
  `--coalesce-locals` (many `catch`es in one function) and `--code-folding` (many equal endings),
  and memory in `--simplify-locals` (`-O4` on 4,000 plain statements needed over 330 MB, now under
  100). Output is unchanged.
- **Fixed: `wasm-objdump -x` on malformed custom sections.** In a `linking`, `reloc`,
  `target_features` or `name` section that makes no sense it stopped without a word; it now warns,
  with the offset, as upstream does (the exit code stays 0). What it prints is bounded by the size
  of the input: subsections that overlapped made 106 KB print 8.6 GB.
- **Fixed: `wasm-opt -pii` / `--partial-inlining-ifs` without a number is an error.** It took the
  next word in its place, a file name included, and went on.
- **Fixed: `wasm-opt` took a name every JavaScript object has (`constructor`) for an option, a
  feature or a pass**, and failed on it or ignored it. An input file may have such a name.
- **Fixed: an index with a sign is refused in the text format** ("expected var (name or index)").
  `br -1` was reported as an internal error, and `call +0` was read as `call 0`.
- **Fixed: the interpreter refused a module built through the API with one node as several operands**
  ("left an operand it was given unread") when the node was deep.

- **Output change. Fixed: `-O2` and above, `-Os` and `-Oz` could break a function that leaves one of
  a multi-value call's results on the stack.** After `call $two` and one `local.set`, the call's
  other result still waits for a later instruction, or for a branch to discard it. Passes that move
  or remove code (`--remove-unused-brs`, `--vacuum`, `--code-folding`) took such a set for a
  statement that leaves nothing. The output was an invalid module, or a valid one that computed a
  wrong value. Through 4.2.0.
- **Output change. Fixed: `--dae` (and `-O2` and above, `-Os` and `-Oz`) wrote an invalid module
  when one operand of a call gave two of its parameters**, such as a `block (result i32 i32)`, and
  a parameter was removed. Such a call's function keeps its parameters. Through 4.2.0.
- **Output change. Fixed: `-O2` and above, `-Os`, `-Oz` and `--simplify-locals` could lose a write
  to a local at the end of a legacy `try`'s body.** When a `catch` read that local, the write moved into the
  handler, so after a `try` in which nothing threw the local still held its old value.
  `try_table` was not affected. Through 4.2.0.
- **Output change. Fixed: `--simplify-locals` moved a call that can throw past a write to a local
  inside a `try` or `try_table`**, so the handler read the local's new value where the program gave
  it the old one. No `-O` level was seen to do it. Through 4.2.0. A local that no handler can still
  read does not stop the move, so `try` code is smaller than before in places (corpus -Oz −6 bytes).

- **Output change. From `-O2`, and at `-Os` / `-Oz`, a `block` no branch names is written without
  its `block` and `end`, as upstream's writer does (StackIR `removeUnneededBlocks`); added:
  `Module.optimizeStackBlocks` and the writer option `stackBlocks`.** `Module.optimizeStack` (-O3,
  -Os, -Oz) now includes it. Six -Oz 135,470 → 135,464 (−6), -O2 137,946 → 137,940 (−6), corpus
  -Oz 793,430 → 793,078 (−352), -O2 795,860 → 795,635 (−225) bytes; -O4 unchanged (its output
  has no such block).
- **Output change. `-O1` runs upstream's function passes at level 1, in upstream's order.** It ran
  none before. As upstream's level 1: `--pick-load-signs`, `--code-pushing`, `--local-cse`,
  `--code-folding` and `--rse` are left out and `--precompute` is the plain one. Smaller -O1
  output: six 165,752 → 148,280 (upstream 148,194), corpus 899,161 → 842,352 bytes. -O2 and
  above, -Os and -Oz are unchanged.
- **Output change. `--dae` is upstream's whole dead-argument-elimination, and `-O2` and above
  run `--dae-optimizing` where they ran `--dae` (before the function passes); added:
  `--dae-optimizing` (`DeadArgumentEliminationOptimizing`).** As upstream's: a result no caller
  uses is removed (each `return`'s value dropped); an operand with side effects is moved to a
  local before the call, so the parameter can still go (not an operand that reaches into the
  stack beneath it, which our IR keeps there: that parameter stays); a change upstream finds
  unprofitable is not made; dae-optimizing re-optimizes the functions it changed. Six -Oz 135,484 → 135,470 (−14),
  -O2 137,945 → 137,946 (+1, accepted by the owner), corpus -Oz 793,499 → 793,430 (−69) bytes.
  Upstream runs dae-optimizing after the function passes; there it costs six -O2 +106.
- **Output change. `-O2` and above, and `-Oz`, run `--code-pushing` in the function passes after
  the first `--precompute-propagate` and `--optimize-instructions`, as upstream does; added:
  `--code-pushing` (`CodePushing`).** A `local.set` whose value has no side effect, and whose local
  is read only after it, moves past a conditional branch to the path that reads it, or into the
  one arm of an `if` that reads it, so the other paths do not compute it. Smaller output on the
  six benchmark modules and the corpus: six -Oz 135,504 → 135,484 (−20), -O2 138,101 → 137,945 (−156), corpus -Oz 793,500 → 793,499 (−1) bytes.
- **Output change. `-O2` and above run `--once-reduction` after the first
  `--remove-unused-module-elements`, as upstream does; added: `--once-reduction`
  (`OnceReduction`).** A function that runs its body only the first time (an `if` on a global it
  then sets) is not called again where an earlier call certainly ran; a once function whose body
  only calls another once function loses its own guard. One difference from upstream: a
  `return_call` to such a function stays (upstream turns it into `nop`, which loses the return;
  reported as WebAssembly/binaryen#9540). The six benchmark modules and the corpus are unchanged.
- **Output change. `-O2` and above, and `-Os` / `-Oz`, run `--reorder-globals` after the last
  `--remove-unused-module-elements`, as upstream does; added: `--reorder-globals`
  (`ReorderGlobals`) and `--reorder-globals-always` (`ReorderGlobalsAlways`).** In a module with
  128 or more globals, the most-used globals get the lowest indices, so the instructions that
  name them take fewer bytes: upstream's order (use counts, a global before the initializers
  that read it, imports first). The six benchmark modules and the corpus are unchanged (none has
  128 globals).
- **Output change. `-O1` and above run `--duplicate-import-elimination` after
  `--duplicate-function-elimination`, as upstream does; added: `--duplicate-import-elimination`
  (`DuplicateImportElimination`).** A function imported again under the same module and field
  name, with the same type, is replaced by the first import everywhere it is referenced. The six
  benchmark modules and the corpus are unchanged (none repeats an import).
- **Output change. `--merge-locals` works as upstream's does:** after a copy from one local to
  another, the reads of the original that follow it read the copy, and only when that is not
  possible the copy's reads read the original (before, only the second); a copy keeps all of its
  changes or none. The six benchmark modules −39 bytes at `-Oz`, −40 at `-O4`; the corpus −213
  at `-Oz` and `-O3`. Run speed unchanged.
- **Output change. `--remove-unused-brs` turns a block that starts with a dropped `br_if` to
  itself into an `if` (or a `select`), as upstream's does.** Before, only a `br_if` without a
  value was. The six benchmark modules −43 bytes at `-Oz`, −19 at `-O2`; the corpus −47 at
  `-Oz`, −132 at `-O3`. Run speed unchanged.
- **Output change. `--simplify-locals` gives a block a result in more cases, as upstream's
  does:** the `local.set` at each way out of the block need no longer come right before it,
  only be free to move there, and a `br_if` out of the block counts as a way out (its value
  becomes a `local.tee`). The six benchmark modules −75 bytes at `-Oz`, −77 at `-O2`; the
  corpus −33 at `-Oz`. Run speed unchanged.
- **Output change. `-O2` and above run `--rse` before the final `--vacuum`, as upstream does;
  added: `--rse` (`RedundantSetElimination`).** A `local.set` that writes the value its local
  already holds is removed. The six benchmark modules −28 bytes at `-Oz` and `-O2`; the corpus
  −2 at `-Oz` (+3 at `-Os`). Run speed unchanged.
- **Output change. `--coalesce-locals` chooses which locals share a slot as upstream's does:**
  copies weigh each pair of locals (one on a loop back edge more, an `if` arm that reads a local
  counts), the most-copied locals are placed first, each in the slot it shares the most copies
  with, and of two orders the one removing more copies is kept. Its result no longer depends on
  how the locals happen to be numbered. `-Oz` output on the six benchmark modules −76 bytes,
  `-O2` −188; the corpus −75 at `-Oz`. Run speed unchanged.
- **Output change. `--coalesce-locals` merges locals that hold the same value, as upstream's
  does:** a copy through a `local.tee`, two locals given the same constant, and a constant zero
  beside a local still at its default no longer keep separate locals. This undoes a size loss at
  `-O4` from `--simplify-locals-nostructure` (the six benchmark modules +1,684 bytes; now 469
  below binaryen's `-O4`), and `-O2` and above shrink: the six −398 bytes at `-Oz`, −170 at
  `-O2`; the corpus −510 at `-Oz`. Run speed unchanged.
- **Output change. `-O2` and above run `--simplify-locals-nostructure` where upstream does,**
  before the locals are coalesced, in every round of function passes: the six benchmark modules'
  `-Oz` output −13 bytes, the corpus −516; `-O2` +77 on the six. Run speed unchanged.
- **Fixed: `-O4` could run an operand of a `br_table` that carries a value twice.**
  `--flatten` gave every target of such a `br_table` the same value object, and a later pass
  that rewrote it rewrote it for every target. With `--simplify-locals-nostructure` in the
  pipeline, the spec testsuite's `left-to-right` `br_table` called its left operand twice at
  `-O4`. Each target now gets its own copy, as upstream's `--flatten` does.
- **Output change. `--simplify-locals` moves a value that holds control flow, as upstream's
  does:** a `local.set` whose value is a block, a loop or an `if`, or holds a branch, now sinks
  into the `local.get` that reads it, where nothing between them stops it. `-Oz` output is
  smaller on real compiler output (the six benchmark modules −93 bytes, `-O2` −121; the corpus
  −1,509). **Added: `--simplify-locals-nostructure`**, upstream's variant that sinks but gives
  no block or `if` a result.
- **Output change. `--simplify-locals` gives an `if` a result, and `--remove-unused-brs`
  simplifies a set of one, as upstream's do:** an `if` whose arms end by setting one local is
  set once, with the values as its results; one without an `else` gets an `else` that reads
  the local back; and a set of an `if` with a `br` arm becomes a `br_if` and a set, one with
  an arm that reads the local back an `if` without an `else`. `-O4` output on the corpus is
  2,787 bytes smaller (it was 4,931 above `-O3`, now 1,710); `-Oz` on the six benchmark
  modules −11 bytes, on the corpus +3.
- **Output change. `--merge-blocks` does the rest of what upstream's does:** a block at a later
  operand gives its leading children to the list when they may run before the operands evaluated
  before it; a block in a list merges into it (a labelled one up to its first branch to it); a
  dropped block takes the drop inside, its branches' values becoming drops; and a block among a
  `throw`'s operands is lifted up to the first operand with side effects. `-Oz` output is smaller
  on real compiler output (the six benchmark modules −24 bytes, `-O2` −46; the corpus −135).
- **Output change. New passes `--simplify-globals` and `--simplify-globals-optimizing`, as
  upstream's, and every `-O` level runs one near its end:** a global nothing reads loses its
  writes, an immutable or never-written global's constant value replaces its reads, a global
  written once with a constant at the start is folded into its initializer, and a global that only
  copies an imported one reads the import instead. The optimizing form (at `-O2` and up, `-Os`,
  `-Oz`) reoptimizes each function it changed. `-Oz` output on the corpus is 220 bytes smaller;
  the six benchmark modules are unchanged.
- **Added: `PassRunner.addDefaultFunctionOptimizationPasses()`**, as upstream's: the function
  passes of the runner's levels, which the optimizing passes re-run on what they changed.
- **Output change. `--vacuum` (and every `-O` level, which runs it) turns a dropped
  `local.tee` into a `local.set`**, as upstream's Vacuum does: one byte less each, and the
  passes after it see a plain set. `-Oz` output is smaller on real compiler output (the six
  benchmark modules −27 bytes; the 421 corpus modules −16); `-O2` unchanged there.
- **Output change. `-Os` and `-Oz` reuse a repeated two-instruction expression**, such as a
  repeated `(i32.load offset=N (local.get $sp))`, through a local, as `-O2` already did. Upstream
  binaryen's `-Os` / `-Oz` do not (a deliberate difference): the six benchmark modules' `-Oz` is
  320 bytes smaller, the corpus 145, with run speed unchanged.
- **Output change. `--memory-packing` packs modules with passive segments or instructions
  that name a segment, as upstream's does:** a passive segment nothing copies from goes, and a
  passive segment is split around long runs of zeros, its `memory.init`s becoming copies of the
  pieces and `memory.fill`s of the zeros. Unlike upstream's, every trap stays as it was: a
  `memory.init` that may trap, and its segment, are left as they are. No change in size on the six
  benchmark modules or the corpus, which hold no passive segment.
- **Output change. `--code-folding` folds what several places end with before the same
  `return_call`, as before a `return`, and a `try` no longer stops it outright:** as upstream's,
  only a tail item that may throw (a call, `throw`, `throw_ref` or `rethrow`) stays inside a
  function or block holding a `try`. The corpus's `-Oz` is 2 bytes smaller.
- **Output change. `--remove-unused-brs` treats a loop whose body is one named block as
  upstream does:** the loop rules apply to that block's statements, and a `br_if` out of the block
  with statements after it, its only branch, becomes an `if` holding them. No change in size on
  the six benchmark modules or the corpus.
- **Output change. `--local-cse` sees equal code that a pass built as equal, and
  `--constraint-analysis` knows what an `if` or `br_if` on `local.tee $c (comparison)`
  proves:** the comparison, and `$c` is 1 where it holds and 0 where it does not (upstream
  keeps only `$c != 0`). LocalCSE can now reuse an `if`'s condition inside its arm without
  losing the folds that followed from it. `optimize()`'s `-Oz` is 6 bytes smaller on the six
  benchmark modules and 108 on the corpus; `-O2` on the six 7.
- **Output change. `--simplify-locals` (and `-O2` and up) passes a multi-value call's results
  straight to their consumers**: `call $f; local.set; local.set; local.get; local.get; f64.add`
  becomes `call $f; f64.add` where nothing else is emitted between, and a call whose two
  values are read together moves to that read, past constants and other code it may pass, even
  where the code reuses the locals. The 421 corpus modules' `-Oz` is 1,627 bytes smaller (`-O3`
  2,237), now below upstream binaryen's; the six benchmark modules make no multi-value calls and
  are unchanged.
- **Output change. `-O2`, `-Os` and `-Oz` inline a function whose body is one instruction on
  its parameters in order** (such as `(f64.gt (local.get 0) (local.get 1))`), as upstream
  binaryen 133 does at every level: the call is never smaller, and constant arguments fold. The
  corpus's `-Oz` is 1,080 bytes smaller; the six benchmark modules' 6 (`-O2` 14); `-O3`, which
  inlined these already, is unchanged.
- **Output change. `--remove-unused-brs` (and the `-O` levels, which run it) takes five more of
  upstream binaryen's rules**: three or more `br_if`s testing one value against nearby constants
  become one `br_table`; a `br_table`'s entries that only repeat its default go from its end,
  and from its start when that saves bytes; `if c (then (br $l v))` becomes `drop (br_if $l v
  c)`; `if c1 (then (br_if $l c2))` becomes one `br_if` on a `select`; and an `if` choosing
  between two constants becomes a `select` also when its condition holds a multi-value call.
  The corpus's `-Oz` is 284 bytes smaller (`-O3` 358); the six benchmark modules' `-Oz` 69
  (`-O2` 71).
- **Output change. `--remove-unused-brs` removes the block around a loop whose exit is a `br_if`
  partway down its body**: `block $out (loop $in A (br_if $out c) B (br $in)))` becomes `loop $in
  A (if !c (then B (br $in)))`, the form of every `while` loop that tests its condition after
  some work. It also turns an `if` of any two side-effect-free arms into a `select`, joins an
  `if` that holds only another `if` into one, drops a block that ends `(br $self v)`, and makes
  a `br_table` with one entry besides its default a `br_if`. Below `-Oz`, code that now runs
  unconditionally is limited by upstream binaryen's cost rule. The corpus's `-Oz` is 1,077 bytes
  smaller (`-O2` 1,081, `-O3` 1,196); the six benchmark modules' 5; run speed unchanged.
- **Output change. `--optimize-instructions` (and `-O2` and up) takes many more of upstream
  binaryen's rules**: a condition drops what only changes which non-zero value it is (`x != 0`,
  `0 - x`); `select` between 0 and 1 becomes its condition (or its `eqz`), and over 0 / 1
  values an `and` or `or`; `eqz a & eqz b` becomes `eqz (a | b)`, and `a != 0 | b != 0`
  one test; comparisons against 0, -1, 1 and the signed limits take their shorter or constant
  form; `x + 5 == 7` becomes `x == 2`, `eqz (x - y)` `x == y`; multiplying, dividing or taking
  the remainder by a power of two becomes a shift or a mask; a signed operation on a value that
  cannot be negative (including a local only ever given such values) becomes unsigned. The
  corpus's `-Oz` is 2,141 bytes smaller (`-O2` 2,110, `-O3` 2,238, `-Os` 2,113); the six
  benchmark modules' `-Oz` 532 (`-O2` 501), now below upstream binaryen's; run speed unchanged.
- **Output change. `--precompute` (and `-O2` and up) computes a value that is constant once a
  local is written**, such as `(i32.wrap_i64 (i64.shr_u (local.tee $x (i64.const …)) (i64.const
  52)))`, keeping the write; an `if` on such a value takes its arm. Inlining leaves this shape
  when a constant argument meets the callee's arithmetic. The corpus's `-Oz` is 582 bytes
  smaller (`-O2` 574, `-O3` 844); the six benchmark modules are unchanged.
- **Output change. `--local-cse` (and `-O2` and up) reuses in an `if`'s `then` arm a value its
  condition computed**, as upstream binaryen does: the arm is entered only from the condition.
  Every allocator's grow check (`memory.size` shifted, compared, then computed again) is the
  common case. The corpus's `-Oz` is 622 bytes smaller (`-O2` 748, `-O3` 634); the six
  benchmark modules' `-Oz` 179 (`-O2` 166); run speed unchanged.
- **Output change. `--remove-unused-module-elements` (and every `-O` level, which runs it)
  removes an imported function nothing references**, as upstream binaryen does: no call,
  `ref.func`, table entry, export or start function names it. The optimized module asks the
  host for that many fewer imports; an import object that still supplies them works unchanged.
  The corpus is 666 bytes smaller at every level (most often an unused WASI `proc_exit`); the
  six benchmark modules are unchanged.
- **Output change. `--code-folding` (and `-O2` and up) writes once the value every way out of a
  block carries**, as upstream binaryen does: a block whose `br`s and fall-through all end with
  the same value (such as `(local.get $p)`) gives none, and the value follows it; a block that
  is a statement's first operand runs before that statement. The corpus's `-Oz` is 210 bytes
  smaller (`-O2` 230, `-O3` 210, `-Os` 210); the six benchmark modules are unchanged.
- **Output change. `--vacuum` (and every `-O` level, which runs it) takes upstream binaryen's
  empty-arm and drop rules**: an `if`'s empty `else` is not written (one byte, which the
  printed text never showed); an empty `then` with an `else` becomes the `else` under the
  inverted condition; an `if` with nothing in either arm is its condition, dropped only if it
  has effects; and a dropped value that nothing needed (no trap, write or branch) goes. The
  corpus's `-Oz` is 225 bytes smaller (`-O2` 225, `-O3` 224, `-Os` 225, `-O1` 8); the six
  benchmark modules' `-Oz` 40 (`-O2` 38); run speed unchanged.
- **Output change. `--coalesce-locals` (and `-O2` and up) no longer declares a local the code never
  names**, as upstream binaryen's ReorderLocals does not: such a local kept a slot of its type,
  a new one if the function had none. The corpus's `-Oz` is 571 bytes smaller (`-O2` 529,
  `-O3` 546, `-Os` 571); the six benchmark modules' `-Oz` 28 (`-O2` 20); run speed unchanged.
- **Output change. New pass `--constraint-analysis`, run by `-O3`, `-Os` and `-Oz`**, a port
  of upstream binaryen 134's: what the conditions a function branches on prove about its locals
  is followed through its control flow, and a comparison those facts decide becomes its result,
  a read of a local known to hold a constant becomes the constant, and code no path reaches
  becomes `unreachable` (`if (x == 10) { … x != 0 … }` reads `1`). The corpus's `-Oz` is 444
  bytes smaller; the six benchmark modules' `-Oz` 353; `-O2` unchanged; run speed unchanged.
- **Output change. Inlining takes a call whose first operands are values a multi-value call left
  on the stack**, as upstream binaryen does: `(call $f (pop) (pop) (local.get $l))` after
  `(local.set $l (call $g))` was never inlined, since a `pop` cannot enter the inlined body's
  block; those values now go to locals just before the statement. The corpus's `-Oz` and `-Os`
  are 123 bytes smaller, `-O2` 175; `-O3`, which also inlines small helpers at such calls, is
  786 bytes larger and still 0.96% under upstream's; the six benchmark modules are unchanged.
  So is a call whose operands are one multi-value call's results, `(call $h (call $g …))`: 12
  bytes more at `-Oz`.
- **Output change. New pass `--duplicate-function-elimination`, run at every level**, a port of
  upstream binaryen 134's: of functions with the same type, locals and body, the first is kept
  and every call, `ref.func`, table element, export and start function naming another names it;
  repeated while it finds any. It runs first and again after inlining, where upstream places it.
  The corpus's `-Oz` is 890 bytes smaller (`-O1` 1,317, `-O2` 1,131, `-O3` 1,072, `-Os`
  1,136); the six benchmark modules' `-Oz` 121, `-O2` 125; run speed unchanged.
- **Output change. `--remove-unused-module-elements` removes a table nothing uses**, as upstream
  binaryen does: a table the module alone can see that no live instruction names, with its
  element segments and the functions only they held (a one-slot table holding a trapping stub,
  left by some compilers). Not when a segment could trap at instantiation, nor a table before
  one kept, nor when removing its segments would renumber one an instruction names, nor while a
  `ref.func` names a function only those segments declare. The corpus's `-Oz` is 150 bytes
  smaller; the six benchmark modules unchanged.
- **Output change. New pass `--directize`, run before each inlining round and last**, a port of
  upstream binaryen 134's: a `call_indirect` of a constant slot, in a table nothing outside the
  module sees and nothing in it changes, becomes the direct `call` of the function there, or the
  trap it would be (a slot past the end, an empty one, a function of another type). Only in a
  module whose types are all plain function types. The corpus's `-Oz` is 241 bytes smaller
  (`-O3` 360); the six benchmark modules unchanged.
- **Output change. New pass `--merge-blocks`, run by `-O2` and up**, as upstream binaryen's
  places it (after code-folding and again after remove-unused-brs): a block a statement evaluates
  first gives its leading statements to the list the statement stands in, and the copies it
  forced go (an inlined function's wrapper, mostly). The corpus's `-Oz` is 1,357 bytes smaller
  (`-O2` 1,208, `-O3` 1,613, `-Os` 1,310); the six benchmark modules' `-Oz` 84, `-O2` 70; run
  speed unchanged.
- **Output change. `--remove-unused-brs` makes a `br_table` with few entries besides its
  default plain branches**, as upstream binaryen's does: one of only its default is a `drop` of
  the index and a `br`, one with a single other entry a `br_if` and a `br`, and (when
  shrinking) one of 13 or more entries whose only others are its first and last two `br_if`s on
  a new local. The corpus's `-Oz` is 78 bytes smaller (`-O2` and `-O3` 48); the six benchmark
  modules unchanged.
- **Output change. `--remove-unused-brs` removes a `br` carrying several values that ends
  its own block**, letting the values fall through, as it already did for one value. The corpus
  is 17 bytes smaller at every level from `-O2`; the six benchmark modules unchanged.
- **Output change. `--ssa-nomerge` numbers the locals it adds in the order their sets end
  in the function**, as upstream binaryen's does (it numbered them grouped by the local they came
  from), which lets `--coalesce-locals` pack them tighter. The corpus's `-Oz` is 100 bytes smaller
  (`-O3` 96, `-Os` 181); the six benchmark modules' `-Oz` 24; run speed unchanged.
- **Output change. `--remove-unused-brs` puts a loop's going round again behind the branch
  out before it**, as upstream binaryen's `optimizeLoop` does: the code after an `if` whose arm
  branches out of the loop moves into its other arm, so that branch can flow out and go; and the
  pass sweeps a function again while this fires. The corpus's `-Oz` is 36 bytes smaller; the six
  benchmark modules' `-Oz` and `-O2` 5; run speed unchanged.
- **Output change. New pass `--reorder-locals`, run after each `--coalesce-locals`
  and, at `-O1`, once**, a port of upstream binaryen's: a function's locals sorted by how often they
  are used, the unused dropped, then grouped by type as upstream's binary writer lays them out (so
  each type is one entry of the declaration list). The corpus's `-Oz` is 900 bytes smaller (`-O2`
  874, `-O3` 902, `-O1` 1,717); the six benchmark modules' `-Oz` 74, `-O2` 60.
- **Output change. `--merge-blocks` moves a loop's tail out of the loop**, as upstream
  binaryen's does: the statements after the last one that branches back run once, after the loop,
  so they follow it. The six benchmark modules' `-Oz` and `-O2` are 2 bytes smaller; the corpus
  unchanged.
- **Output change. `--remove-unused-brs` removes an `unreachable` after a loop that never
  falls through**, at the end of a block without a result. The six benchmark modules' `-Oz` and
  `-O2` are 22 bytes smaller; the corpus unchanged.
- **Output change. `-Oz` runs its passes three times**, each run after the first on the last
  one's output read back, or fewer when a run changes nothing (`wasm-opt -Oz` and `wasmOpt`).
  The `optimize()` methods of the API and of the binaryen.js-style module run `-Oz` three times
  too, on the module itself, since a caller may hold it (new: `optimizeRoundsInPlace`): the six
  benchmark modules 118 bytes smaller than one run, 32 more than read back.
  `--converge` reads each round back too. The six benchmark modules' `-Oz` is 173 bytes smaller,
  the corpus's 285 (now 0.73% and 1.54% below upstream binaryen 134's); run speed unchanged;
  `-Oz` takes about 2.5 times as long.
- **Output change. The passes that look for equal code find it whatever order a node's fields
  were made in**: CodeFolding, DuplicateFunctionElimination, MergeSimilarFunctions, Directize,
  RemoveUnusedModuleElements, SimplifyLocals and DeadArgumentElimination compared nodes by their
  JSON, so a node one pass built and the same node from the reader could differ. The six benchmark
  modules' `-O2` is 23 bytes smaller.
- **Output change. `--simplify-locals` (and every `-O` level from `-O2`) reads a copy's
  value from whichever local is read more**, as upstream's does: after `local.set $x (local.get
  $y)`, along straight-line code, reads of `$y` read `$x` when `$x` has more reads (or the
  other way), and the copy becomes a `local.tee` at its first read; a copy into a local that
  already holds the value goes. The six benchmark modules' `-Oz` is 42 bytes smaller (`-O2`
  52), the corpus's 168 (`-O4` 1,633); run speed unchanged.
- **Behaviour change. `wasm-opt` reads its command line as upstream's does.**
  - **Order:** each `-O` flag runs its level's passes where it stands among the passes named, at
    its own levels: `--vacuum -O2` runs vacuum, then `-O2` (it ran vacuum only), and `-O2 -O2`
    runs `-O2` twice. `-O` is `-Os`, as upstream.
  - **Levels:** `-ol N` / `--optimize-level N` and `-s N` / `--shrink-level N` set the levels the
    named passes and later `-O` flags take, and run nothing alone (they read `N` as the input).
  - **New options:** `--skip-pass` / `-sp`; upstream's feature flags (`--enable-simd`,
    `--disable-exception-handling`, `-all`, `--mvp-features`, …), which set the features the
    input may use; `--name=value` for any option; upstream's spellings `-n` /
    `--no-validation`, `-cw`, `-pa`, `--debuginfo`, `-q` / `--quiet`; `--dae`.
  - **`--pass-arg KEY@VALUE`**, upstream's form, works (it set nothing); `KEY=VALUE` still does.
  - **Refused, where they were skipped:** an unknown short option (`unknown option -x`), an
    upstream option binaryang does not implement (`-tnh`, `--fast-math`, source maps, …), and a
    second input file.
  - **Library:** `WasmOptOptions.passes` takes `-O1` … `-Oz` entries;
    `PassOptions.passesToSkip`, `WasmOptOptions.features`, `resolvePassName`, and a levels
    argument to `PassRunner.addDefaultOptimizationPasses` are new.
- **Output change. `-O4` runs upstream's -O4 passes**: before, it ran `-O3`'s and nothing more.
  Each run of the function passes now starts with `--flatten`, then
  `--simplify-locals-notee-nostructure` (new pass: a set moves only into its one read, never as a
  `local.tee`, and no block gets a result), then `--local-cse`, as upstream binaryen 134 does at
  `-O4`. A function `--flatten` cannot flatten (one with `try_table` or `br_on_*`) is optimized
  unflattened, where upstream's `-O4` crashes. Output is valid and computes the same; `-O4` code is a little larger than `-O3`'s (the
  corpus 0.8%, the six benchmark modules 0.07%), with run speed the same, and `-O4` takes about
  a third longer than `-O3`.
- **Fix. A function written without `(type …)` gets the type the text format gives it**, a
  final function type with no supertype: `wat2wasm` (and every tool that reads text) gave it an
  earlier `(type $t (sub (func …)))` with the same signature, a type still open to subtypes, so
  a `call_indirect` or `ref.cast` against the function's type could pass or trap where it
  should not. Only modules declaring such non-final function types are affected. Through 4.2.0.
- **Fix. `--remove-unused-brs` no longer turns an `if` into a `select` when its condition leaves
  a value for later code**: in stack code such as `call $two; if (result i32) … end; i32.add`
  (a two-value call whose first value the `i32.add` uses), the `select` took that value as an
  arm, and the optimized module computed a different result. Through 4.2.0.
- **Fix. `--simplify-locals` no longer moves a multi-value call under an operand pushed before
  its local's read**: in hand-written stack code (`call $two; local.set 3; local.get 1;
  local.get 3; f64.mul; …; local.set 2`) the call's first value went above `local.get 1`, and
  the optimized module computed a different result.
- **Output change. Fixed: the optimizer could change what a GC module computes.** Its control-flow graph had no
  edge for `br_on_null`, `br_on_non_null`, `br_on_cast` or `br_on_cast_fail`, so a local set
  before one of them and read only where it branches to looked dead from that set:
  `-O2` / `-O3` (PrecomputePropagate, CoalesceLocals) rewrote the read. Through 4.2.0.
- **Output change. `-O1`, `-O2` and `--vacuum` now optimize a module with a `br_on_*` or a `try_table` catch
  that branches to a loop with parameters.** Through 4.2.0 the optimizer refused such a valid
  module and exited 1.
- **Output change. `wasm-objdump -x` prints every section, as wabt's `wasm-objdump -x` 1.0.41 does**: tables,
  memories, tags, globals with their initial values, the start function, data count, element
  segments, code sizes, data segments with a hex dump, and the `name`, `target_features`,
  `linking` and `reloc.*` custom sections (any other custom section: its name). Names come from
  imports, exports, the name section and linking symbols, as upstream's; the output starts with
  a blank line and the module's name, as upstream's. Through 4.2.0 it stopped after the exports.
  Where we differ on purpose: a `v128` global's initial value is printed (upstream prints a
  leftover value), a GC instruction as an initial value is named, a struct or array type prints as
  `(struct)` or `(array)` without its fields, and names are made printable.
- **Output change. `wasm-objdump` (and `-h`) prints the section table as wabt's does**: capitalized section
  names in a 9-character column, `start: N` for the start section, a custom section's name at
  the end of its line, and no blank line after the table. Through 4.2.0 the names were lower
  case, padded wider, and a custom section's name stood in the name column.

## 4.2.0

A minor release: hardening against hostile input, and fixes to how the command-line tools write
their output. Nothing is removed or renamed in the API. It is a minor because behaviour changes:
`wat2wasm -o -` now writes standard output, more Windows output paths are refused, deeper
nesting now reads, and the optimizer has new limits on huge functions.

**Writing output**

- **`wat2wasm -o -` writes the module to standard output**, as wabt's `wat2wasm` 1.0.41 does.
  Through 4.1.2 it wrote a file named `-`. (`wasm2wat -o -` still writes a file named `-`, as
  wabt's does.)
- **A failed write to standard output is one line and exit 1** on Bun, Node and Deno (a reader
  that went away, a full disk). Through 4.1.2, `wasm-bundle`, `wasm-ctor-eval` and `wasm-opt`
  with `-o -` did not report it, and `wat2wasm` and `wasm2wat` writing to standard output did not
  report it as one line and exit 1 either.
- **A closed standard output is refused on Bun on Linux, and only there.** Node and Deno reopen a
  closed standard output as `/dev/null` before any program runs, so it cannot be told from a
  deliberate discard; Bun on macOS has no `/proc` to ask, and on Windows a closed handle arrives as
  `NUL`. Everywhere but Bun on Linux the write still succeeds into nothing.
- **`-o` to a FIFO with no reader is refused at once** (Linux, macOS). It waited forever.
- **Windows: output paths are written only in the forms Windows resolves as files**: a plain or
  UNC path, `\\?\X:\…`, `\\?\UNC\…`, `\\.\X:\…`, and a one-name device path such as `\\.\NUL`.
  Every other namespace form is refused with one line (`\??\…`, `\\.\GLOBALROOT\…`,
  `\\.\pipe\…`, a bare `\\?\nul`, …). Through 4.1.2 some of them reached the NUL device: the
  write was discarded and the tool exited 0.
- **No write reaches a device through a path that only contains a device name**: not through a
  device name inside a `\\.\` path, not through a UNC path ending in `nul` (a file on the share),
  and not through a directory named `nul`. A directory is always refused. A one-name `\\.\` path
  is still opened as the device it names: `\\.\NUL`, but equally `\\.\C:` or `\\.\PhysicalDrive0`
  (a raw volume) if the process may open it, so a service passing untrusted paths to the tools
  must refuse those itself.
- **`\\?\` paths with a `/`, a `.` or `..` segment, an empty segment or a `:` stream are
  refused** before anything is written. Through 4.1.2 some left a temporary file behind.
- **Every message the tools print is escaped**: file names, option values, export names and
  operating-system errors can no longer send control characters to the terminal. A line break in
  a name can no longer forge a line of the tool's own output (through 4.1.2 it was printed as is),
  and bidi marks and invisible tag characters are escaped too. A one-line message is at most
  1,000 characters before escaping (an escaped character prints as six characters, or nine for
  one outside the Basic Multilingual Plane such as a tag character).

**Nesting**

- **The nesting limit (256 levels) is the same at every stage.** The binary reader counted a
  loop, an if or a try twice, so it refused 129 to 256 nested ones that every other stage accepted;
  the text parser did the same for folded `if` and `try` (from about 136). They now read them.
- **Every way in refuses a module past the limit** with the nesting error, instead of running
  out of stack: text annotations, folded `delegate`, long chains of operands, `.wast` scripts,
  and modules built through the API given to `createPass().run`, `resolveNames`,
  `validateModule` or `ExprVisitor`.
- **The optimizer never builds past the limit.** Inlining, SimplifyLocals, the stack form at
  `-O3`/`-Os`/`-Oz` and RemoveUnusedBrs stop short of it, so a valid program always optimizes.
  Through 4.1.2 a function of 500, 1,000 or 2,000 chained assignments failed at `-O2`, `-O3`
  and `-Oz` alike, and one of 20,000 ran out of memory (wasmtk's letter C48).

**Untrusted input** (README, "Limits on untrusted input", has a row for each)

- **The passes a crafted module made quadratic are bounded**: PrecomputePropagate (a 60 KB
  module needed 5.8 GB), SSANoMerge and MergeLocals, SimplifyLocals, CoalesceLocals and Inlining.
  Past each limit the function is left as it is, which is still correct. Memory still grows with
  the input: dense straight-line code costs about 2.5 to 3.7 KB of peak memory per input byte at
  `-O2` (1.5 MB took 5 GB and minutes), so a service optimizing untrusted modules should cap their
  size and run the optimizer with a memory limit.
- **Error reports are bounded**: 100 diagnostics are printed, then a count; a long source line
  is shown as a window around the error, and long names are cut.

**Fixed**

- `struct.new_desc` with a null descriptor is known to trap, so the optimizer no longer removes
  a global that runs it; `ref.get_desc` is typed as the engines type it.
- Characters that act on a terminal while staying invisible (U+061C, the Unicode tag block, lone
  surrogates) are escaped in names.

Repository only (nothing here is in the package):

- The gate compares `wat2wasm`'s bytes with the real wabt `wat2wasm` over the spec suite and the
  corpus, and checks the spec suite's own expected results, not only V8's.
- The optimizer is checked at every level, with calls to imports logged and floats compared by
  their bits, and a size ratchet holds it against binaryen 133's `wasm-opt` (the corpus at `-Oz`
  is 0.101% larger).
- A failed gate step keeps its full output in a private folder and names its failing tests (the
  README's section for maintainers says how long the logs are kept; the gate itself does not ship).

## 4.1.2

The same package as 4.1.1 — **nothing in it changed**. The release workflow changed: after
publishing to npm it now waits up to 10 minutes for npm to show the version's provenance (it
waited 3, and npm took 3 to 4 minutes at 4.0.0 and 4.1.1, so both of those publish runs ended red
with everything published). Each check says what the registry answered, so a refusal or a rate
limit is no longer reported as missing provenance.

## 4.1.1

A patch release: two fixes from [issue #1](https://github.com/synapticforge1/binaryang/issues/1),
reported by trackoor (<https://ucsbplse.github.io/>). Nothing is added, removed or renamed.

- **`wasm-opt -O2`, `-O3` and `-O4` no longer refuse a valid module that has a value left in
  unreachable code before a block's last `br`.** Through 4.1.0 they threw `optimized module
  failed validation: … type mismatch at end of block` (`-O1` was fine). RemoveUnusedBrs removed
  the block's trailing `br` after checking only the statement just before it, but an earlier
  statement in unreachable code, such as `(i32.eqz (br 0))`, can leave a value that only that
  `br` discarded. The output was never wrong: the module failed our own check after
  optimizing, and nothing was written.
- **The validator refuses a `sub` type that declares more than one supertype.** The GC proposal
  allows at most one, and V8 refuses more, but through 4.1.0 `wasmValidate` and
  `wat2wasm(..., { validate: true })` accepted it. Such a module, which validated before, now
  gets the error `sub type N declares K supertypes; at most 1 allowed` (so do the `wasm-validate`
  command and the `wat2wasm` command, which validates by default).

Repository only (nothing here is in the package):

- The publish workflow uses `actions/checkout` 7.0.1 and `actions/setup-node` 7.1.0 (Dependabot
  #2 and #3), with setup-node's automatic dependency cache turned off.
- The privacy scan accepts GitHub's support address, which Dependabot signs its commits with.
- `bun run bump` runs the previous release's tests in a work tree that is committed and has the
  binaryen test corpus, so neither shows up as a behaviour change.

## 4.1.0

A minor release: fixes for writing to devices and one new command-line flag. Nothing is removed
or renamed, and no calling code needs to change. It is a minor because the CLI gains a flag.

- **`-o NUL` works on Deno on Windows.** Through 4.0.0 it failed with `cannot write 'NUL':
  EISDIR` on Deno (Bun and Node were fine): Deno refuses to create-or-truncate the device.
- **`wasm-bundle` writes no `.wit` beside a device.** Through 4.0.0, `-o NUL` created a file
  named `NUL.wit` in the current folder on Windows, and `-o /dev/null` tried to write
  `/dev/null.wit` on Linux (and said it could not). The bundle's `.wit` is now skipped when the
  output is a device.
- **Every spelling Windows reads as a device works with `-o`:** `NUL.`, `nul `, `NUL:` and the
  like were refused with `EINVAL` through 4.0.0.
- **`-o /dev/stdout` and `-o /dev/stderr` write to the tool's own output on every OS** (also
  `/dev/fd/1` and `/dev/fd/2`, and `/proc/self/fd/1` and `/proc/self/fd/2`, which Git Bash
  passes for them). On Linux they failed when standard output was a pipe or a socket.
- **When the module goes to standard output, it goes there alone.** `wasm-bundle`, `wasm-opt`
  and `wasm-ctor-eval` print their report ("Wrote WASM: …"), and `wasm-opt` its minify map, to
  standard error then; through 4.0.0, `wasm-bundle -o -` and `wasm-ctor-eval -o -` put their
  progress lines into the module bytes.
- **`-o CON` with no console attached is refused naming the device**, where 4.0.0 gave a bare
  `EINVAL`.
- **`binaryang --self-check`** tries every file operation the command-line tools use on the
  machine it runs on, in a temp folder it removes, and reports each; exit 1 if one fails. Every
  operation is tried or failed, never skipped: an account that may not make a symbolic link
  fails that step, saying how to allow it (on Windows, Developer Mode or an administrator).
- Internal, not an export: every call to the system is in one module, `src/host.ts` (it was
  `src/cli/io.ts`).

Repository only (nothing here is in the package):

- `bun run portability` fails on a file, path, OS or process API outside `src/host.ts`.
- The Bun test run uses JavaScriptCore with memory64 on, and no test is listed as a known Bun
  difference any more; no test is skipped on any platform.
- A test no longer leaves a temp folder behind on each run.
- `bun run release` reads the latest completed review from one hash that `bun run review:record`
  writes, instead of from the review notes.

## 4.0.0

A major release from four security and hardening reviews. It **refuses hostile input in one
place, the same on every runtime**, makes the command-line tools safer with files, and adds one
option. Nothing is removed or renamed, and **no calling code needs to change**. It is a major
because the project's compatibility gate counts any changed declaration as breaking, and
`readBinary` in `./compat/binaryen` gained an optional parameter; and because some inputs that
3.0.4 accepted are now refused: read the first section.

### Behaviour changes — inputs now refused

- **One nesting limit, 256 levels, on every runtime.** Every stage that walks
  a module (the binary reader, the WAT parser, the writers, the optimizer, the interpreter, the
  bundler) refuses deeper nesting with the same message. 3.0.4's limit depended on the stage and
  the runtime: around 400 to 5,000 levels, more on Bun. Real compilers' output nests about 25
  levels. A module that the optimizer itself nests past 256 is refused after optimizing.
- **Malformed UTF-8 in WAT text is refused** where it stands, in every tool. It was silently
  replaced. A leading byte-order mark is read the same way everywhere.
- **Locals are bounded:** a module may declare at most 1,000,000 locals plus one per byte of its
  size. The interpreter holds the locals of all active calls to 4,000,000 (`maxStackLocals`).
- `readBinary` refuses a function or tag declared with a type that does not exist, as upstream.
- `wasm-interp` refuses more `--argument`s than the export takes, and `--argument` without
  `--run-export`. Missing arguments still default to zero.
- `-o` with an empty value, or with no value in `wasm-bundle` and `wasm-ctor-eval`, is refused.

### Command-line tools

- A tool whose output is not its input's format **refuses to write over its input**
  (`wat2wasm a.wat -o a.wat`, a case variant, a hard link).
- **Every write is atomic** (a temporary file, then a rename). A folder that denies new files still
  lets an existing writable output be overwritten in place. A bad output path is
  `tool: cannot write …`, never a stack trace.
- **`-o NUL` and `-o /dev/null` reach the Windows null device.** 3.0.4 created a file named `NUL`.
- Inputs over 1 GiB are refused.
- **Names print inert:** module names, file names and echoed source lines in `wasm-objdump`,
  `wasm-interp`, every error message and WIT comments are escaped, so a crafted module cannot send
  terminal control sequences.

### Library

- **New:** `readBinary(bytes, { validate })` in `./compat/binaryen` (off by default, as upstream),
  and `OptimizeError`, which the binaryen facade's optimizer throws.
- CoalesceLocals is no longer quadratic: a function with more than 20,000 referenced locals is
  left as it is.
- The interpreter charges fuel for bulk work (per element, per 8 bytes, per local), and
  `memory.grow` no longer copies the memory on every grow. When the host's JavaScript stack runs
  out before the interpreter's call limit, the call stops with "ran out of its host's stack"
  rather than trapping: the interpreter cannot tell what the program would have done.
- A module built through the API is checked as well: reused subtrees are bounded, the optimizer
  unshares them in place, the writers and the bundler refuse two definitions with one name, and
  the bundler refuses a relocation its copies disagree on.

### Documentation

- README § "Privacy": the tools and the library collect nothing, read no environment and make no
  network request.
- README § "Limits on untrusted input" lists every limit above, and what counts as untrusted.

## 3.0.4

The same package as 3.0.3 — **nothing in it changed**. The project's own checks changed: the
test that runs the library in real browsers is now two faster jobs (Chromium, Firefox and WebKit
in Playwright's own container image; Chrome, Edge, Brave and Opera on GitHub's runner), so a
broken package mirror on GitHub's side no longer stalls it.

## 3.0.3

The same package as 3.0.2 — **nothing in it changed**. This is the first release made in the
project's new release order: CI checks the commit first, then CI creates the tag, then the GitHub
Release page, then the publish to JSR and npm, all in one run. Until now the tag was pushed by
hand before CI had checked anything.

## 3.0.2

The same package as 3.0.0 and 3.0.1, released again so that **npm** gets it: neither reached npm
(both are on JSR), so npm goes from 2.2.2 to 3.0.2. **Coming from npm's 2.2.2, read 3.0.0
below** — a major release with breaking changes. Nothing in the package changed.

## 3.0.1

The same package as 3.0.0, released again for **npm**: 3.0.0 reached JSR, but its npm publish
failed in the release workflow. 3.0.1's npm publish failed too, so 3.0.1 is on JSR only and npm's
first 3.x is 3.0.2 (above). Nothing in the package changed.

## 3.0.0

A major release. **The binaryen facade's numbers are now binaryen.js 132's**, `i64.const` refuses
its old two-argument form, `wasm-objdump -d` is upstream's disassembly flag (refused for now),
and the minimum Bun is 1.4.4 — README § "Breaking Changes" has the migration. It also fixes **two
optimizer defects that changed what optimized code computes**, makes many tools behave as
upstream wabt's (`wasm2wat` validates, `wasm-validate` is silent on success, `wasm-objdump -x`
prints upstream's details), and refuses several inputs it used to accept or guess at.

### ⚠️ Breaking

- **`./compat/binaryen`: the type IDs, `Features` bits, a new module's features and the default
  shrink level are binaryen.js 132's.** A new module starts with the MVP features, and the
  default shrink level is 1, as binaryen.js. Code that names them (`binaryen.i32`,
  `binaryen.Features.GC`) is unaffected; **code that compares or stores the NUMBERS sees new
  values.** `getFunction` now returns an imported function too (its info has `module` / `base`),
  and `getFeatures()` exists.
- **`i64.const(low, high)` throws** "i64.const now takes a single argument (which can be a
  bigint)", as binaryen.js 132 does. It dropped `high` silently, so a JavaScript caller using the
  pre-132 form built the wrong constant. Pass one `bigint` (or a `number`).
- **`wasm-objdump -d` is upstream's `--disassemble`, and is refused** (exit 1) until binaryang has
  a disassembler. In 2.2.x `-d` printed the section details: use **`-x`** (`--details`), upstream's
  flag, new in this release.
- **Bun 1.4.4 is the minimum Bun** (it was 1.4.0). Nothing known fails on 1.4.0 – 1.4.3, but they
  are no longer tested. The minimum follows the newest Bun the project tests on.
- **`wasm2wat` validates by default**, with upstream's default features: an invalid module, or one
  using a feature outside the defaults without its flag, is refused where it was printed. It takes
  upstream's feature flags and `--no-check`; the library's `wasm2wat()` takes `validate` and
  `features`.
- **An unknown option is an error** in `wasm-strip`, `wasm2wat` and `wasm-objdump`; they skipped
  it. The dangerous case: `wasm-strip in.wasm --output=out.wasm` (upstream's spelling) stripped
  `in.wasm` IN PLACE and never wrote `out.wasm`. `--output=FILE` now works in `wat2wasm`,
  `wasm2wat` and `wasm-strip`, and `--section=NAME` in `wasm-strip`.
- **The wabt facade's `parseWat` feature bag gates**: a partial bag means upstream's default
  features plus the keys given (it enabled only the keys given).

### Fixes — re-optimize what you shipped

- **Inlining a function that ends in a tail call returned from the CALLER** (`-O2`, `-Oz`,
  `--inlining`, and `-O3` for two forms), skipping the rest of the caller; a void one could
  produce an invalid module. If you optimized a module that uses tail calls, re-optimize it.
- **SimplifyLocals moved a local write past a call that may throw inside a `try`** (`-O2`, `-O3`,
  `-Oz`, `--simplify-locals`), so the handler read the old value. If you optimized a module with
  exception handling, re-optimize it.
- **`wat2wasm` wrote the wrong value for an integer-spelled `f32.const` of more than 53 bits**
  (`f32.const 18014399583223809`) — it rounded twice — and refused one just below the largest
  float's rounding midpoint.
- `wasm-ctor-eval` could write invalid modules (a null in a non-nullable local, renumbered data
  segments), and now removes an empty constructor's export.
- `wasm-opt` judged its output with the host engine, so a valid memory64 module would not
  optimize on Bun; it uses binaryang's validator now. MergeLocals, SSANoMerge and StackIR no
  longer hide a failure.

### Changed — output as upstream wabt's

- `wasm-validate` prints nothing on success and no `INVALID` line after errors: read the exit
  code.
- `wasm-objdump -x` prints upstream wabt 1.0.41's lines, character for character (a `Section
  Details:` heading, `nil` / `i32` results, `sig=N`, names without `$`, limits with `max=`); the
  library's `wasmObjdump(bytes, { details: true })` the same. The type section is counted in rec
  groups.
- `wasm-interp` prints integers unsigned (`i32:4294967295`) and floats with their sign and NaN
  payload (`-0`, `nan:0x…`); `--run-all-exports` runs only exports that take no arguments; an
  import nothing supplies is refused before anything runs.
- `--generate-names` uses upstream's names (`$env.imp`, export names, `$p0` / `$l2`, labels `$B` /
  `$L` / `$I` / `$T`); `wasm-opt <pass> -S` keeps the names.
- Diagnostics: an unknown local is `undefined local variable "$x"`; SIMD lane and shuffle
  mismatches name the instruction.
- The wabt facade's `toText({ foldExprs: false })` is linear, and `foldExprs: true` forces folding.
  An empty `(rec)` group is kept, in text and in bytes.

### Changed — refuses what it guessed at

- A raw control character inside a WAT string; a segment with no offset; a branch hint not on an
  `if` / `br_if`; a library-built tag with no type index; a memory alignment exponent ≥ 64 (it was
  written as bytes that do not say it); a non-constant `struct.new_desc` descriptor in a constant
  expression; `wasm-interp --argument` / `--fuel` and `wasm-ctor-eval --fuel` values they cannot
  read (the typed form `f32:8` is taken).

### Changed — accepts what it refused

- A `memory.copy` between a 64-bit and a 32-bit memory; `-O2` and up on a function that branches
  to its own frame; a table's initializer, `(table 1 funcref ref.null func)`; `./api`'s `if` /
  `block` producing a value; binaryen facade `align` 0 (natural alignment).

### New

- `wasm-objdump -x` / `--details`; `wasm2wat`'s feature flags and `--no-check`; the wabt facade's
  `validate()` and `toBinary().log`; `Export.loc` in `./ir`.

## 2.2.2

A patch release: the validator now checks a legacy `delegate` properly, and its type-mismatch
messages read as upstream wabt's. Nothing is added, removed or renamed.

### Fixes

- **A legacy `delegate` was never checked.** `wasm-validate`, `wasmValidate` and `wat2wasm` (which
  validates by default) accepted a `delegate` naming a label that does not exist —
  `(func (try (do) (delegate 1)))` — and checked nothing after a `try … delegate`, so
  `(func (result i32) (try (do) (delegate 0)))`, a function that ends with an empty stack,
  validated. Both are refused now, as upstream wabt, wasm-tools and V8 refuse them, the first with
  upstream's words, `invalid depth: 2 (max 1)`. **If binaryang called a module with legacy
  exception handling valid and an engine refused it, this is why; re-validate it.** Modules that
  were valid stay valid. Reported by wasmtk.

### Changed

- **Validation errors read as upstream wabt's.** Every type-mismatch message now has upstream's
  form: `type mismatch in implicit return, expected [i32] but got []` where binaryang said `type
  mismatch in function, expected 1 elements on the stack but got 0`; `type mismatch at end of
  block, expected [] but got [i32, i32]` where it said `type mismatch at end of end`; `type
  mismatch in drop, expected [any] but got []`. A one-armed `if` with a result is reported once,
  as ``type mismatch in `if false` branch``, not twice. An error at a function's end points at
  its last instruction. No module changes verdict; code that matches the old message TEXT needs
  the new words.
- The README's JSR install section says that npm 12 (bundled with Node 24.21) refuses the alias
  `npx jsr add` installs, and gives the `.npmrc` line that allows it (`allow-remote=all`).

## 2.2.1

A patch release with one fix: **`wasm-strip` now leaves every section it keeps exactly as it
was.** Nothing is added, removed or renamed.

### Fixes

- **`wasm-strip` / `wasmStrip` re-encoded the module instead of copying it.** It removed custom
  sections by decoding the module and writing it back, so the sections it kept came out
  re-encoded: a linker's padded LEB numbers were written in their shortest form. The code meant
  the same, but its bytes were not the input's (zig-debug's code section, for one, went from
  64,910 to 59,154 bytes), and a kept section that points at code by byte offset went stale. After
  `wasm-strip -s name`, a relocatable module's `reloc.CODE` / `reloc.DATA` sections, or a kept
  `.debug_line`, pointed at the wrong bytes; `wasm-bundle` refused such a module. Now the module is
  still decoded, so malformed input is reported as before, and the output is the input minus the
  removed sections, byte for byte — the same bytes upstream wabt's `wasm-strip` writes. **If you
  stripped only some sections from a relocatable or DWARF-carrying module with an earlier
  release, strip it again from the original.** Stripping every custom section gave a valid,
  equivalent module before too, only smaller than upstream's.
- A module that decodes but could not be re-encoded (an index past the end of its section) is no
  longer refused by `wasm-strip`; it is stripped, as upstream's tool does. `wasm-validate` still
  reports it.

Optimizing is unchanged: `wasm-opt` rewrites the module and writes the shortest encoding, as
upstream does.

## 2.2.0

A minor release that settles **which features a reference type needs**, as wasm-tools has it,
and closes **four validator gaps** where binaryang accepted what wasm-tools refuses (reported by
the wasmrt and wazmrt runtimes, which take their `--features` meaning from `./definitions`).
`./definitions` now states those rules as data. Nothing is removed or renamed.

### Changed

- **Which features a reference type needs follows wasm-tools.** Every reference type needs
  reference types. A typed reference to a type index, `(ref $t)` or `(ref null $t)`, needs
  function references **or** GC — before, function references alone, so with GC on and function
  references off a function returning `(ref $s)` was refused. `(ref any)` and the other GC heap
  types (`eq`, `i31`, `struct`, `array`, `none`, `nofunc`, `noextern`) need GC — the non-null ones
  were gated by function references. `(ref func)` / `(ref extern)` need function references; the
  exception types need exception handling. With reference types switched off, typed references
  and GC types are now refused.

### Fixes

- **Four checks the validator lacked**, each refused by wasm-tools: `ref.test`, `ref.cast` and
  `br_on_cast` naming a type index past the type section; a `stringref` type (no feature enables
  that proposal); importing or exporting a mutable global with `--disable-mutable-globals`, which
  changed nothing; and a `call_indirect` table index written in more than one byte with reference
  types switched off (WebAssembly 1.0 writes the single byte `0x00`).

### New

- **`./definitions`: the type and encoding rules as data** (D2 data version 2.2.0).
  `FeatureDefinitions.typeRules` (`FeatureTypeRule`) says which features each value type needs,
  and `encodingRules` (`FeatureEncodingRule`) which features each encoding or module structure
  needs — a mutable global's import or export, more than one table or memory, a shared or 64-bit
  memory, a table initializer, and so on. `needs` (`FeatureNeeds`) lists groups, every group
  needing at least one of its features. binaryang's tests prove every rule against the validator.

## 2.1.0

A minor release. Above all a fix: **`wasm-validate` and `wat2wasm` refused every module with a
function table under their default features** — every real C, Rust, Zig and TinyGo build with an
indirect call — in every release since at least 1.5.3. Also: **tail calls are portable** under
`wasm-opt --target portable`, `return_call_ref` needs only function references, the validator
gains two feature checks it lacked, and `./definitions` records each feature's prerequisites and
the specification's releases. Nothing is removed or renamed.

### Fixes

- **A module with a function table was INVALID under the default features.** `wasm-validate` with
  no feature flags, `wat2wasm` (which validates by default) and `wasmValidate(bytes, { features:
  defaultFeatures() })` refused an element segment written as a list of function indices — the
  WebAssembly 1.0 form every module with an indirect call has — with "typed reference in elem
  segment not allowed: enable the functionReferences feature". Every release checked, 1.5.3 to
  2.0.0. `wasm-opt`, and callers passing `allFeatures()`, were not affected. If you were told a
  valid module was invalid, this is why.
- **`return_call_ref` needs function references only, not tail calls**, as upstream wabt,
  wasm-tools and wasmtime have it and as the function-references proposal (which defines it) says.
  With tail calls switched off it was refused ("tail call not allowed"). `./definitions`: D1's
  `feature` for `return_call_ref` is `functionReferences` (data version 1.0.1).
- **Two feature checks the validator lacked**, both refused by wasm-tools: `funcref` / `externref`
  as a value type (a parameter, result, local, global, or an `externref` table) now needs
  reference types — a `funcref` table and its element segment do not, as in WebAssembly 1.0 — and a
  table's initializer expression needs function references. Both were accepted with the feature
  switched off.
- `./definitions`: D4's probe counts for relaxed SIMD and wide arithmetic were double (40 and 8;
  20 and 4 modules exist).

### Changed

- **`wasm-opt --target portable` keeps tail calls** (`return_call`, `return_call_indirect`,
  `return_call_ref`) instead of refusing the module. The portability profile had excluded them as
  "refused by wasmer"; that measurement passed wasmer `--enable-tail-call`, a switch wasmer
  refuses itself, and wasmer runs every tail call without it. The profile was re-measured on all
  fourteen engines on 2026-10-24 and agrees everywhere; `./definitions`: D4 data version 1.1.0.

### New

- **`./definitions`: each feature's prerequisites and the specification's releases** (D2 data
  version 2.1.0). `FeatureDefinition.requires` lists what a feature's proposal states it builds on
  (function references on reference types; GC on both; relaxed SIMD on SIMD; custom descriptors
  on GC). It is recorded, not enforced: each instruction is still gated by its own feature, so with
  GC on and function references off, `call_ref` is refused and a GC struct is accepted, as wasmtime
  and wasm-tools do. `FeatureDefinitions.presets` (`FeaturePreset`) names the feature sets of the
  specification's releases — `wasm1`, `wasm2` (binaryang's defaults), `wasm3` — and `all`.
- **The opcode guide**, `docs/opcode-guide.md` in the repository (not in the package): the whole
  portability profile for projects that produce, run or load modules.

## 2.0.0

A major release, for **one breaking change**: the `sat-float-to-int` feature-flag spelling,
deprecated in 1.17.0, is removed — use upstream's `saturating-float-to-int` (README § Breaking
Changes). Also new: **the interpreter runs threaded modules** (shared memory and atomics). Nothing
else is removed or renamed.

### ⚠️ Removed — breaking

- **`--enable-sat-float-to-int` / `--disable-sat-float-to-int`**, deprecated in 1.17.0, are gone:
  spell them as upstream wabt and wasm-tools do, `--enable-saturating-float-to-int` /
  `--disable-saturating-float-to-int`. The old spelling is now an unknown option.
  `./definitions`: `FeatureDefinition.cliAliases` is removed, and D2's data version is 2.0.0.

### New

- **The interpreter runs shared memory and atomics** (`wasm-interp`, `wasm-ctor-eval`). A module
  with a shared memory was refused outright ("unsupported: a shared memory"), so threaded builds
  could not be run or constructor-evaluated. Now every atomic runs, single-threaded: misaligned
  accesses trap as engines trap them, `memory.atomic.notify` wakes no one (there is no other
  thread), and `memory.atomic.wait` returns "not-equal" or "timed-out" — a wait with no timeout,
  which no thread could ever end, is reported as a hang instead of running forever.

## 1.17.0

A minor release: **every command answers `--help`**, `wasm-opt` can **replace TinyGo's libc copy
loops with one `memory.copy`**, the saturating float-to-int feature flag takes **upstream's
spelling** (the old one still works, deprecated), and **switching multi-value off now works**.
Nothing is removed; without the new flags, output does not change.

### New

- **Every command answers `--help` and `--version`.** `--help` prints what the command does,
  examples, and every option it accepts, in upstream wabt's layout (the feature flags of
  `wat2wasm` and `wasm-validate` included, each as the switch away from its default), and exits 0.
  Before, every command but the root reported "unknown option --help" and exited 1.
- **`wasm-opt --memcpy-to-bulk-memory`**: TinyGo's wasi-libc `memcpy` / `memmove` loops become one
  `memory.copy` each, 9–11% off a TinyGo module, at the same speed; also done under
  `--target portable` with an optimization level. Only code that is byte for byte a known
  wasi-libc copy is replaced. Every call with a defined result behaves the same; a `memcpy` of
  overlapping ranges (undefined in C) and a copy out of bounds (a trap either way) do not.

### Changed

- **The saturating float-to-int feature flag is spelled as upstream spells it:**
  `--enable-saturating-float-to-int` / `--disable-saturating-float-to-int`, as wabt and
  wasm-tools. The old `sat-float-to-int` spelling still works, with a warning naming the new one;
  it is deprecated, and removing it will be a major version. `./definitions`: D2's `cli` for
  `satFloatToInt` is now `saturating-float-to-int`, with a new `cliAliases` field listing the old
  spelling (data version 1.1.0).

### Fixes

- **Multi-value can be switched off, as upstream allows** (`--disable-multi-value`, or
  `multiValue: false`). It was accepted and changed nothing: a function with several results, or a
  block with parameters, validated with multi-value off. Now `wat2wasm` and `wasm-validate` refuse
  what upstream wabt refuses, in its words: a function type with several results ("multiple result
  values are not supported without multi-value enabled."), a block, loop or if with parameters
  ("block params not currently supported."), and — in a binary, as wabt and wasm-tools — a block
  type written as a type index ("expected valid block signature type"). Multi-value is on by
  default, so nothing changes unless it is switched off.

### Documentation

- **What lowering relaxed SIMD costs** (README): measured on Node, Bun and wasmtime, from no cost
  (swizzle, laneselect) to about 3–5× for `min` / `max` and up to about 4× for the dot products, on
  a loop of nothing but the instruction.

## 1.16.1

A patch release with **no change to the package**: the library, the command line and the
documentation are those of 1.16.0. It is released to check this repository's release tooling, whose
compatibility check misread 1.16.0's version bump as a change to the command line's help text (the
help text names the version). 1.16.0 itself was published correctly.

## 1.16.0

A minor release: **`wasm-opt --target portable`** makes a module run, with the same behaviour, on
every widely used WebAssembly engine, or says exactly which features stop it and which engines
refuse them; **two new lowering passes** it uses; and the **portability profile** behind it as data
in `./definitions`. Nothing is removed or renamed, and without the new flags no output changes.

### New

- **`WideArithmeticLowering`** (`wasm-opt --wide-arithmetic-lowering`): `i64.add128`,
  `i64.sub128`, `i64.mul_wide_s` and `i64.mul_wide_u` become plain `i64` arithmetic, so a module
  using them runs on V8 (Chrome, Edge, Node, Deno), Safari's engine, WasmEdge, wasmer, wazero and
  Firefox ESR, which refuse the proposal. Exact for every input; one small helper function per instruction used. Runs
  only when asked for — no default pipeline includes it — and no other output changes.
- **`RelaxedSimdLowering`** (`wasm-opt --relaxed-simd-lowering`): the 20 relaxed-SIMD instructions
  become plain SIMD-128 computing the WebAssembly specification's deterministic profile, so a module
  using them runs on wasmer and wazero, which refuse them, and gives the same result on every
  engine, where the relaxed instructions differ by hardware. One small helper function for the dot
  products, if used. Runs only when asked for; no other output changes.
- **`wasm-opt --target portable`** (library: `target: 'portable'`): the output runs, with the same
  behaviour, on wasmtime, wasmer, WasmEdge, wazero, Node, Deno, Bun, Chrome, Edge, Firefox (release
  and ESR) and Safari's engine. What some of them refuse is lowered first (memory64, custom page
  sizes, wide arithmetic, relaxed SIMD, legacy exception handling); a module using what nothing
  lowers (GC, tail calls, multi-memory, custom descriptors, `br_on_non_null`) is refused with a
  `TargetError` naming each such feature and the engines that refuse it. Without `--target`,
  nothing changes.
- **`./definitions` adds D4, the portability profile**: `PROFILE_DEFINITIONS`,
  `profileDefinition(name)` and `profiles.json` — each feature's tier, the engines measured refusing
  it, and the builds measured.

### Documentation

- **Wide arithmetic and Safari** (README): the README said the wide-arithmetic instructions run on
  Safari; Safari's engine refuses them (Bun's JavaScriptCore runs them).
- **The README lists `./definitions`** among the package's imports.

- **Multi-memory and Safari** (README): the README said JavaScriptCore runs multi-memory modules;
  Bun's does, but Safari ships multi-memory only in Technology Preview, so a module for Safari
  should use one memory.

- **The README's Migrating section opens with a Breaking Changes table**: every release that removed
  or renamed something you could import (1.6.0, 1.7.0, 1.12.0), and how to migrate. From the next
  release on, a break is released as a major version, and the release tooling checks it.

### Licensing

- **Binaryen is now attributed, as its licence requires.** binaryang ports parts of both wabt and
  Binaryen, but `NOTICE.md` named only wabt, and no file derived from Binaryen said so. `NOTICE.md`
  now carries both projects' notices, and each derived file names the upstream sources it came
  from or was written against, with their copyright years — including the command-line tools
  modelled on wabt's. No code changed.

## 1.15.0

A minor release: **one new optimizer pass, `SSANoMerge`**, which makes `-O3`, `-Os` and `-Oz`
output smaller on real compiler builds at the same run speed. Nothing is removed or renamed, and
output at the other levels does not change.

### New

- **`SSANoMerge`** (`wasm-opt --ssa-nomerge`): a local that holds several values one after
  another becomes one local per value, where no read can see two of them. It runs first in the
  `-O3`, `-Os` and `-Oz` pipelines, as in Binaryen, and lets later passes merge code that differed
  only in which local it read: smaller output on real compiler builds, the same run speed.

### Repository

- **The git history was rewritten, and every commit hash of this repository changed.** It removed
  personal information from commit metadata and from a few files. The tags `v1.5.1` to `v1.14.0`
  now point at the rewritten commits; the packages published under them are unchanged. The
  provenance of those releases (JSR's transparency-log entries, npm's attestations) names the old
  hashes; the old → new commit of every tag is in `cmem/publishing.md` § "The history purge".
  Upstream wabt and Binaryen commits keep their hashes. A clone made before 2026-10-23 carries the
  old history: clone again, and do not push from it.

## 1.14.0

A minor release: **a module built for 64-bit memory now runs on Safari and Bun** (JavaScriptCore),
through a new pass that keeps the module's behaviour where Binaryen's does not. Nothing is removed
or renamed, and no other output changes. Tested on the spec suite's 64-bit modules and on real
compiler output: Rust, Zig and Emscripten builds, Emscripten's own JavaScript glue unchanged, run
to the right result on JavaScriptCore once lowered.

### New

- **`Memory64Lowering`** (`wasm-opt --memory64-lowering`; `--table64-lowering` is an alias): 64-bit
  memories and tables become 32-bit ones, so a module runs on engines without memory64 —
  JavaScriptCore, in Safari and Bun. Unlike Binaryen's pass of the same name it keeps the module's
  behaviour: an address, index or length of 2^32 or more still traps out of bounds, with the trap
  the original raises, where Binaryen's wraps it (a load then reads the wrong bytes, a store
  overwrites them, and `call_indirect` calls the wrong function). A lowered memory holds at most
  65,535 pages and a lowered table 2^32 − 2 elements; a module that starts larger is refused. An
  imported or exported 64-bit memory or table becomes a 32-bit one.

### Documentation

- **Making a module run on Safari and Bun** (README): which features JavaScriptCore refuses, and
  the pass for each — `--memory64-lowering`, and `--translate-to-exnref` for legacy exception
  handling (`delegate`), which already made such modules run there (every spec assertion holds).
- The README said JavaScriptCore runs multi-memory modules with up to 127 memories; measured, the
  limit is 100.

## 1.13.3

The same package as 1.13.2, released again so that it carries provenance on both registries.
1.13.2's publish to JSR failed after the upload (a registry-side response was not JSON), so JSR
1.13.2 has no provenance and npm never received it. 1.13.3 is published to JSR and, for the first
time from the release workflow, to npm as `@synapticforge1/binaryang`, each with provenance.
Nothing in the code changed.

## 1.13.2

### New

- **On npm:** the package is published to npmjs.org as
  [`@synapticforge1/binaryang`](https://www.npmjs.com/package/@synapticforge1/binaryang), alongside
  JSR's `@jrmarcum/binaryang` — the same code, version and subpaths. `npm install` needs no `.npmrc`,
  and the command line runs as `npx binaryang`. From this version on, each release is published to
  both registries from the same tag, with provenance on both. (1.13.1 is on npm too, published by
  hand to create the package; it carries no provenance.)

### Documentation

- The README covers both registries: how to install from each, the two package names (the examples
  use JSR's; from npm, write `@synapticforge1/binaryang`), and `npx binaryang`. Nothing in the
  code changed.

## 1.13.1

### Documentation

- The repository has moved to
  [github.com/synapticforge1/binaryang](https://github.com/synapticforge1/binaryang); the README's
  links and CI badge point there. The old address redirects. The package name, `@jrmarcum/binaryang`,
  is unchanged, and nothing in the code changed.

## 1.13.0

A minor release: **an optimizer within 0.7% of upstream `wasm-opt -Oz` on real compiler output,
and smaller than upstream at `-O2`**, with three new passes; a validator that could report an
invalid module as valid, now fixed; and a reader that stops early on malformed input. Nothing is
removed or renamed. No valid module's bytes change through `wat2wasm`, `wasm2wat` or a plain read
and write; the optimizer's output moves, and every output still behaves as its input.

### New

- Passes in `./passes`: **`MergeLocals`** (a read of a local that holds a copy of another reads
  the original instead, where the original still holds the value; upstream's `merge-locals`, at
  `-O3` / `-Oz`), **`PrecomputePropagate`** (constants are propagated through locals and folded,
  over and over until nothing changes; it replaces two fixed rounds of `ConstantPropagation` and
  `Precompute` in the `-O2`+ schedule, and both remain) and **`MergeSimilarFunctions`** (at `-Oz`,
  functions that differ only in constants share one body).
- `Module.optimizeStack` in `./ir` (optional): an optimizing run at `-O3`, `-Os` or `-Oz` sets
  it, and the module is then written with a value left on the stack where the code would store it
  in a local and read it straight back (upstream's writer does the same at those levels). A plain
  read and write never sets it and changes no byte.

### Changed

- **Smaller optimized output on real compiler output.** Measured on Rust, Zig and TinyGo builds,
  debug and release, against upstream Binaryen 133: `-Oz` code is 0.7% larger than upstream's
  instead of 10% at 1.12.1 (a Zig debug build 1.9% instead of 31%; a Rust release build and a
  TinyGo `-opt=z` build are smaller than upstream's), and `-O2` code is 2.1% SMALLER than
  upstream's instead of 6% larger. On the 421-module corpus `-Oz` is 0.14% above upstream (1.86%
  at 1.12.1). New in the optimizer, besides the passes above: a comparison masked with `& 1` (or
  any mask the value already fits) and `eqz` of an integer comparison are simplified; identical
  code is written once where several ways reach the same point (before an `unreachable`, a
  `return`, or a block's end); a function in a table no `call_indirect` can reach with its
  signature keeps its slot but not its body, when the table is not visible outside the module;
  branches that go where falling through would are removed, branches to a branch go straight to
  its target, and adjacent conditional branches to one label are merged; dead code after a
  construct that never completes is removed; a parameter written before it is read is removed;
  two plain memory accesses may be reordered (a trap's kind never changes); and inlining and the
  function passes run three rounds. **The price is time:** `-O2` takes about twice as long as at
  1.12.1 and `-Oz` about two and a half times (measured on the corpus: 4.9 s → 9.9 s and
  4.0 s → 10.4 s); `-O1` a little (1.75 s → 1.95 s).

### Documentation

- **Optimizing in the browser** (README): what it is for (shrinking a module the page does not
  control; a size win, with no run-time speedup measured), and a recipe to copy,
  `examples/browser-optimize` in the repository, that optimizes in a Worker with a time limit,
  keeps the original whenever that is not a win, and caches results. CI runs the recipe in every
  browser it tests. The README now says that CI runs the library in Chromium, Chrome, Edge, Brave,
  Opera, Firefox and WebKit (it has since 2026-10-13); it still said that run was only planned.

### Fixed

- **The optimizer could throw** (`-O2` and above, since 1.11.0): a legacy `try` ending both arms of
  an `if`, with an `i64` constant in a `catch` body, made it fail with "cannot serialize a BigInt".
  It now folds such arms like any other code.
- ⚠️ **`wasmValidate` could return `Result.Ok` for an invalid module**, with the error in its
  `errors` list. One check — a block type naming a type that is not a function type — reported
  without failing, and `wasm-validate` then printed the error, printed "OK" and exited 0. The
  result is now `Error` whenever an error was reported, whichever check reported it. Code that
  read `errors` was never affected; code that read `result`, or the command's exit status, was.
- **The optimizer could turn a valid module into an invalid one** when values were left on the
  stack before an `unreachable` (valid wasm: the `unreachable` discards them). `Inlining` wrapped
  the code after them in a block, which ended the discarding, and the values were left over;
  `OptimizeInstructions` rewrote an instruction the bytes never run as if they did. Such values
  are now dropped where they stand before the first pass runs, as binaryen's own reader reads
  them, and an instruction whose operands the `unreachable` cut off is taken apart. Nothing
  changes at run time, and a read-and-write with no pass is byte-exact as before. The same
  preparation could also end a void function with a value (a `select` over unreachable operands
  left where its consumer was removed); it now ends such code with `unreachable`.
- **The binary reader accepted malformed heap types that V8 refuses**, so `wasm-validate` passed
  them and a later writer failed: a heap type byte that is not one (`0x7f`, i32's code); and a
  negative heap type in more than one byte, which was also mis-decoded (a padded `func` read
  wrongly, and an out-of-range value read as `func`). Each is now reported where it is read. A
  SIMD or atomic sub-opcode of 0x10000 or more could also alias a real one and make the validator
  throw; it is reported as unknown.
- **A huge count in a tiny malformed module could keep the reader busy for seconds or hours.** A
  count read from the input (local declaration groups, parameters, results, struct fields, element
  entries, `br_table` targets, `try_table` catches, `select` types, supertypes) drove a loop that
  kept going after its reads ran past the end: 10–14 s per validation for a one-byte change to a
  spec module, hours for a count of 2^32-1. Such a loop now stops at the first failed read, and a
  local declaration count larger than the function body is refused at once, as V8 refuses it.
- **The validator accepted five more invalid or malformed constructs that V8 refuses**: data and
  element segment flags with an undefined bit (each bit was read alone and the rest ignored);
  `br_on_cast` flags with an undefined bit; `br_on_null` / `br_on_non_null` of a value that is not
  a reference; `br_on_cast` / `br_on_cast_fail` of an operand that is not their source type; and
  `ref.null` of a type index past the type section. None of these changes a verdict on any module
  of the spec or proposal testsuites. Two more, refused by every engine and validator tried except
  upstream wabt (wasm-tools, wasmtime, wasmer, WasmEdge, V8, JavaScriptCore): a typed `select`
  with no types (still read and written back byte for byte), and an imported global or table whose
  type names a type that does not exist.
- `wasm-interp` passed `ref.null` for a non-nullable reference argument it defaults (and returned
  it from a stand-in import), printing results no valid run has. Such an export is now reported
  as stopped: there is no default for the type.
- `wasm-interp` passed `ref.null` for a v128 argument it defaults, and for the result of a
  stand-in import returning a v128, and then stopped the run as `invalid`. It passes a v128 zero.

## 1.12.1

### Fixed

- **`Asyncify` restores a paused call's operands on the rewind.** It saved only the locals still
  needed AFTER a call that can unwind, but a rewind runs that call again, so a value read only as
  its operand came back wrong. Seen as a `call_indirect` whose table index was loaded from memory:
  the rewind called table slot 0 (`uninitialized element`, or the wrong function). TinyGo 0.43's
  nested goroutines with a pending `defer` hit it; their output now runs. Asyncify frames grow
  where operands were missed (upstream's are larger still).

## 1.12.0

### Removed

- ⚠️ **Breaking:** the subpaths `@jrmarcum/binaryang/ir/binaryen-ts`, `…/ir/wabt-ts` and
  `…/core/wabt-ts`, deprecated in 1.11.0. Import from `@jrmarcum/binaryang/ir`, which exports
  everything they did, under the same names and from the same declarations.
- ⚠️ **Breaking (type level):** the deprecated type names `Type` (the node-type union) in `./api`,
  which is `ExprType`, and `Features` / `WasmModule` in `./compat/wabt`, which are `WabtFeatures`
  / `WabtWasmModule`. Nothing changes at run time.

## 1.11.0

### New

- **`@jrmarcum/binaryang/ir`** — ONE subpath for the IR. It exports everything `./ir/wabt-ts`,
  `./ir/binaryen-ts` and `./core/wabt-ts` export: the IR's records under both sets of names
  (`Expr` and `Expression`, `Module` and `WasmModule`, … — the same types), the expression
  factories, the module builder, the value and GC types, and `Result`, `ErrorList`,
  `formatErrors`, the feature sets. **One name means one thing there:** `Type` is the value-type
  enum (`Type.I32`), and the union a node's `type` field holds — `Type` in `./ir/binaryen-ts` and
  `./api` — is `ExprType`, the same type.
- `funcAt(module, var)` and `funcSignature(module, func)`: the function a reference names
  (imports first in the index space) and its declared signature.
- **A hang check for the interpreter.** After 2 seconds of running, and every 2 seconds after (just
  above the slowest real run measured), it samples a loop as it comes back to its top; if it comes back again with the same locals and
  operand stack, having changed nothing else, it can never exit, and the run stops with the new
  `Stop` reason `hang` instead of waiting for fuel. It never stops a loop that could still finish.
  `wasm-interp --hang-check=SECONDS` (0 checks from the start) and `--no-hang-check`;
  `InterpreterOptions.hangCheck` in milliseconds, `null` for none.

- **Every export loads in a browser.** 15 of the 22 could not even be bundled for one (`./wat2wasm`,
  `./wasm2wat`, `./wasm-validate`, `./api`, `./passes`, `./compat/binaryen`, the `./tools/*`):
  each tool imported `node:process` (some also `node:fs`, `node:path`) at the top for its CLI.
  No shipped file has a top-level runtime `node:` import now, so a page can import `./wat2wasm`,
  `./passes` and the rest directly. Calling a tool's CLI `main()` in a browser throws an error
  naming the library function to call instead. The CLI itself is unchanged.
- `wasmOpt(input, options)` accepts the module's bytes as well as a path: a `Uint8Array` is
  optimized as given (binary when it starts with `\0asm`, WAT text otherwise), with no file system.
- `InstrCode`, `INSTR_CODES` and `isInstrCode` in `./ir`: the 582 real instructions' opcodes (see
  `Opcode` below), and the check to apply to a computed number before using it as one.

### Deprecated

- `./ir/binaryen-ts`, `./ir/wabt-ts` and `./core/wabt-ts`: import from `./ir`. They remain for
  this release and are removed in a later minor. So is `Type` as the name of the node-type union
  in `./ir/binaryen-ts` and `./api` (use `ExprType`).
- `./compat/wabt`'s `Features` and `WasmModule` type names: use `WabtFeatures` and
  `WabtWasmModule` (the same types). Each name now has one meaning in binaryang — `Features` is
  the validator's feature set and `WasmModule` the IR's module record, both in `./ir`. The old
  names remain for this release. Nothing changes at run time.

### Changed

- ⚠️ **Type-level breaking:** `RefType`'s `heapType` and `nullable`, and `BlockParams`' fields,
  are read-only — `RefType` is now the IR's own reference record, which is. Code that assigns to
  those fields stops compiling; nothing that reads or builds them changes, and nothing changes at
  run time.
- The source tree is one `src/` organised by concept (it was `src/binaryen-ts/` and
  `src/wabt-ts/`). Every subpath keeps its module; no output byte changes.
- **Malformed input gets a typed answer everywhere** (a hardening pass: a depth probe and a
  mutation fuzz over 404 real producer binaries):
  - `readForPasses` and `compat/binaryen`'s `readBinary`: an invalid module the reader can decode
    (an out-of-range index, an unbalanced stack) threw a plain `Error` from an internal stage; it
    is now a `WasmBinaryError` with the validator's diagnostic, at an offset in the file.
  - A module nested deeper than a tool's recursive walk can follow is reported by every tool and
    library entry in its own typed way, saying so (`NESTING_TOO_DEEP`), where a bare `RangeError`
    escaped. The limits themselves are unchanged in this release.
  - The interpreter stops (`Stop`, reason `unsupported`) on a deeply nested valid function instead
    of reporting `trap: call stack exhausted`, and stops with the new reason `invalid` on what only
    an invalid module can do. Deep wasm recursion still traps.
  - `wasm-interp` and `wasm-ctor-eval` validate their input and refuse an invalid module.
    `wasm-bundle` reports a malformed `linking` / `reloc.*` section as a `BundleError` naming the
    input.
- New: `readValidForPasses`, `readValidWat`, and `isStackExhausted`, `NESTING_TOO_DEEP`,
  `nestingTooDeep` in `./ir`.
- `wat2wasm`, `writeWasm` and `writeWat` follow about twice as much block nesting as before (name
  resolution was the shallowest stage, near 384 nested blocks; now about 700 on a cold call).

- ⚠️ **Type-level breaking: the 19 exported `enum`s are const objects** (`BinarySection`,
  `NameSectionSubsection`, `ExternalKind`, `Opcode`, `MiscOpcode`, `GcOpcode`, `Result`, `Type`,
  `ErrorLevel`, `ErrorFormat`, `LinkingSubsection`, `SymbolKind`, `RelocType`, `NameOpts`,
  `LabelType`, `TokenType`, `LiteralType`, `State`, `DataOffset`). Every member keeps its value,
  and `X.Member` still works as a value and as a type. What changes: reverse lookup is gone
  (`Opcode[0x6a]` no longer gives `"I32Add"`, and `0 in ExternalKind` is false; use
  `Object.values(X).includes(v)`), and a plain `number` no longer passes where `X` is expected
  (`let r = Result.Ok; r = Result.Error` needs `let r: Result`). Why: Node's type stripping refuses
  `enum`s, and with them gone binaryang's TypeScript source runs on Node 22.18 through 26 with no
  flag at all.
- ⚠️ **Type-level breaking: `Opcode` is the union of the 582 real instructions**, in the IR's
  encoding (the byte, or `(prefix << 16) | sub` for a prefixed one), generated from the
  instruction definitions; it was `number`. The operator types (`UnaryOp`, `BinaryOp`, the SIMD
  ones, `QuaternaryOp`, `BrOnOp`) narrow with it. Every real instruction is accepted, including
  those no operator table names (atomics, relaxed SIMD). Code passing a computed `number` where an
  `Opcode` is expected stops compiling: check it with `isInstrCode` first. Nothing changes at run
  time.
- The binary reader refuses a SIMD sub-opcode that is no instruction (a reserved `0xfd 0x9a`, or
  any beyond the last): "unknown SIMD opcode: 0xfd 0x9a". It used to decode one as a binary
  operator, so `wasm-validate` passed a module engines refuse and `wasm2wat` printed
  `<opcode:0xfd009a>`. The misc, atomic and GC prefixes already refused theirs.

### Fixed

- **`Asyncify` on TinyGo 0.43's goroutine builds.** On a module that drives its own unwinding
  (it imports `asyncify.*`), a function that calls `asyncify.stop_unwind` or `start_rewind` and
  also reaches a suspend was instrumented, where upstream Binaryen leaves it alone, and the pass
  threw `Flatten: unresolved call target "$asyncify_stop_unwind"`. TinyGo 0.43 generates such a
  function, so `Asyncify` (and `wasm-opt --asyncify`) failed on every goroutine build. The analysis
  now follows upstream, and the reported program runs correctly after the pass. It failed loudly;
  it never produced a wrong module.
- The interpreter, on a module read without validation, stops with `Stop(invalid)` ("a constant
  expression left 0 values, 1 expected") on an element or data offset, or a global initializer,
  that leaves no value. It threw a bare `TypeError`, or stored an `undefined` global that failed
  later. `wasm-interp` validates its input and was never affected.

## 1.10.0

A minor release: **`wasm-bundle`** — one module from many, with ONE memory relocated exactly
through the producers' own relocation entries, the `.wit` written beside it — and the
`(@reloc data)` annotation that lets a text producer mark its addresses. No valid module's bytes
change through `wat2wasm`, `wasm2wat`, a plain read and write, or the optimizer at any level
(the gate's optimize-corpus number is 1.9.0's).

### New

- **`wasm-bundle`** (a CLI command and `@jrmarcum/binaryang/tools/wasm-bundle`): N standalone
  modules — WASI programs or libraries — into one module with ONE memory. Each input's whole
  memory image is laid out at its own base, in input order, and every address the producer
  marked moves with it: the tool-conventions Linking format (`linking` + `reloc.CODE` /
  `reloc.DATA`, what `wasm-ld --emit-relocs` writes; rustc with `-C link-arg=--emit-relocs`,
  `zig wasm-ld --emit-relocs`), consumed as the module is read, each entry tied to the
  instruction at its byte and VERIFIED against the value the code holds — a stale entry (the
  code was rewritten after the link; TinyGo runs `wasm-opt` after `wasm-ld`) is refused like a
  missing one. A module with no marks is refused, or relocated by its data's address range with
  `--unmarked=guess` and a printed warning. The linker's address globals (`__stack_pointer`,
  `__heap_base`, `__heap_end`, `__data_end`, `__memory_base`) move with the image. Exports of
  one name from two inputs: `--on-conflict=prefix|alias|exclude` (`--alias a.wasm=m` names an
  input; `--start=NAME` keeps one `_start`). An import the same in two inputs is declared once;
  an import whose module name is another input's name links to that input's export (as
  `wasm-merge`). Several `start` sections run in input order. Each module keeps its own tables.
  Library: `bundle(inputs, options)` on modules, `wasmBundle(paths, options)` on files. Bundle
  BEFORE optimising; run `-Oz` on the result. **The bundle's `.wit` is written beside it by
  default** (`--no-wit` to skip): its exported functions from core signatures (`s32`, `s64`,
  `f32`, `f64`), kebab-cased, in a world named after the output file — exports with no WIT form
  or name listed in a comment, runtime plumbing (`_start`, `__…`, `cabi_…`) left out, non-WASI
  host imports named. A `.wit` already there that was not generated from core signatures is
  kept. `witFromModule(module, name)` and `emitWitBeside` in `…/tools/witgen`.
- **`(@reloc data)` in WAT** — a relocation mark the assembler turns into the same Linking
  sections. Before an `i32.const` (linear or folded, in a function or a global's initializer),
  the constant is an address in this module's memory; before a data string, every 4-byte word
  of it is. `(@reloc data $sym)` names the symbol. A mark anywhere else, or on a string that is
  not whole words, is an error. Written as `reloc.CODE`, `reloc.GLOBAL` and `reloc.DATA`
  entries against undefined data symbols (the addend is the address), which `wasm-objdump -x`
  reads. This is how a producer that emits WAT (wasmtk's `wasic`) marks its addresses.
- IR: `ConstExpr.reloc` and `DataSegment.relocs` carry the marks; `DataSegment.dataLoc` (set by
  the binary reader) records where a segment's bytes began, which a `reloc.DATA` entry's
  offset points into. `src/wabt-ts/core/linking.ts` decodes and encodes the format.

## 1.9.0

A minor release: **an interpreter and the tools on it, `./definitions` for other projects to
generate from, and an optimizer within 2% of upstream `wasm-opt -Oz` on the corpus** (825,077
bytes to upstream's 809,986 over 421 modules; it was 13% above at 1.8.1). No valid module's bytes
change through `wat2wasm`, `wasm2wat` or a plain read and write; the optimizer's output moves at
every level, and the behaviour gates hold on every one of them.

### New

- **`wasm-ctor-eval`** (a CLI command and `@jrmarcum/binaryang/tools/wasm-ctor-eval`): runs the
  start function and the exported constructors `--ctors=a,b` names at build time and writes what
  they computed into the module — memory as data segments, globals as their initialisers. A
  constructor that reaches a host call (or a trap, or a value the tool cannot write back) keeps
  the code from there on; a complete one's export goes unless `--kept-exports` names it.
  `--ignore-external-input` assumes empty arguments and environment. Opt-in, never part of `-O`;
  run `-Oz` after it. On the corpus: 7% off a fully optimised module.
- **`wasm-interp`** (a CLI command and `…/tools/wasm-interp`): runs exported functions on the
  interpreter and prints each result; a trap by its message, an import the tool was not given as
  a stop — `--run-all-exports`, `--run-export=NAME` with `--argument=V`, `--dummy-import-func`.
- **`@jrmarcum/binaryang/definitions`**: the shared definitions another project generates its
  copies from — D1 the instruction table (582 entries: encoding, immediates, alignment, stack
  signature, gating feature, class), D2 the feature / proposal list, D3 the spec testsuite's trap
  vocabulary with its prefix rule — each with a `dataVersion` and a content `sha256`;
  `opcodeDefinition()`, `verdictClass()`, `featuresForSuite()`. The JSON sources ship in the
  package.
- New passes: `Precompute` (an expression whose value is known becomes it; a constant condition
  picks its arm), `ConstantPropagation`, `CodeFolding`, `MemoryPacking`. `makeConst(literal)` in
  `./ir/binaryen-ts`.

### Changed — the optimizer

- `OptimizeInstructions` folds every scalar and SIMD operator of constants through one numeric
  core, checked against V8 on every instruction the spec lists; never a trap, never a NaN from an
  operator the spec leaves to the engine, never a relaxed-SIMD operator.
- `LocalCSE` reuses any repeated read-only or trapping expression along straight-line code;
  `SimplifyLocals` sinks a set into its only read; `CoalesceLocals` coalesces copies;
  `RemoveUnusedBrs` turns a tail `return` into its value, a cheap `if` into a `select`, `if (c)
  br` into `br_if`, and a block whose only branch is a leading `br_if` to itself into an `if`;
  `Vacuum` splices unnamed blocks; `DeadArgumentElimination` and `Inlining` (upstream's rules
  and schedule, with the function passes again after it) are new in the `-O2` pipeline; a read
  of an immutable constant global is its constant.
- `Asyncify` accepts `call_ref`.

### Changed — the validator

- With `simd`, `signExtension`, `satFloatToInt`, `bulkMemory` or `referenceTypes` turned OFF,
  their instructions are refused; they validated before. Default-on features are unaffected.
- `delegate`, `catch_all` and `try_table` have names in diagnostics and `wasm-objdump`.

### Fixed

- The WAT parser put a folded instruction's missing operands in the wrong slots (a `select`'s
  value and condition swapped, a param-less `throw` taking a value, a multi-result folded child
  shifting its siblings): the bytes were right, the tree was not, so optimising straight from
  parsed text could compute a different result.
- The optimizer could make an invalid or a wrong module of a body where a value sat on the stack
  beneath a two-result call whose first result a later instruction took.
- `i64.add128` / `i64.sub128` accepted a wrong-typed first operand.
- `wat2wasm` no longer reads its own output back to predict text forms: 12% faster, same bytes.

## 1.8.1

A patch release answering the wasmtk team's check of 1.8.0's custom-page-sizes lowering on five
engines (wasmtime, V8, JavaScriptCore, wasmer, wazero): values, trap positions and linking held on
all of them; the trap and link-error KINDS did not. No valid module's bytes change through
`wat2wasm`, `wasm2wat` or a plain read and write.

⚠️ **`compat/binaryen` `getFunctionInfo(f)` changes shape**: `params` and `results` are each ONE
packed type, as binaryen.js returns them — `binaryen.none` for none, the type itself for one, an
array (standing in for a tuple type) for several. They were always arrays (`[]`, `[i32]`), so code
written for binaryen.js (`results === binaryen.none`) took the wrong branch. `expandType` flattens
either shape. Code that read the arrays directly must now call `expandType`. (Released as a patch
by the maintainer's decision.)

### Fixed — `LowerCustomPageSizes`

- **An out-of-bounds access traps as an out-of-bounds access.** A lowered access past the true size
  trapped as `unreachable` on every engine — at the right place, as the wrong kind. It now makes an
  access that is out of bounds for any memory, so the engine raises its own trap ("memory access out
  of bounds" on V8), for loads, stores, atomics, SIMD and `memory.fill` / `copy` / `init` alike.
- **A mismatched link is an import-TYPE error where the engine allows it.** An exported lowered
  memory also exports, under its original name, an immutable i32 global holding its page size, and
  a lowered importer imports that name first. A 64 KiB-page module importing a lowered 1-byte-page
  memory now fails as "incompatible import type" (wasmtime), where it failed as an unknown import.
  The reverse — a lowered importer of a native memory — fails as a type error on engines that check
  imports in order (JavaScriptCore); wasmtime and V8 report its renamed memory as missing, as no
  lowering can avoid. A JavaScript host passes the extra import along with the others.

## 1.8.0

A minor release: **diagnostics you can act on, `wat2wasm` validating as upstream does, the spec's
`proposals/` in the test gate, and custom page sizes on V8.** No valid module's bytes change
through `wat2wasm`, `wasm2wat` or a plain read and write.

⚠️ **Defaults change — read these first:**

- **The `wat2wasm` CLI validates by default, as upstream's does.** An invalid module is an error at
  its `line:col` and exits 1, where it was written silently. `--no-check` restores the old
  behaviour. Validation uses upstream's default feature set, so a module using GC, exceptions, tail
  calls, memory64, multi-memory … needs `--enable-<feature>` or `--enable-all`, as with
  `wasm-validate`. An unknown option is now refused, where it was ignored. The `wat2wasm()` library
  function does not validate unless asked (`validate: true`, with `features`).
- **The binary reader stops at its first error** (`ReadBinaryOptions.stopOnFirstError` now
  defaults to `true`, as upstream; pass `false` to collect more), and **`wasmValidate` does not
  validate a module that failed to decode.** A malformed binary reports one error, the real one,
  where it reported up to 9. `errors[0]` and every `result` are unchanged.
- **Diagnostic text changes.** Binary diagnostics print `file:0000025` (they printed `file:0:0`);
  a location with neither a line nor an offset prints the filename alone. A type mismatch names its
  instruction (`in i32.add`, not `in opcode`). If you parse our diagnostic text, expect it to move.

### Added

- **`LowerCustomPageSizes`** (`wasm-opt --lower-custom-page-sizes`): a memory with a custom page
  size becomes a 64 KiB-page memory with explicit bounds checks and a `<memory>#pages` global, so
  V8 — which has no custom-page-sizes support — runs the module with the proposal's behaviour,
  traps and `memory.grow` included. A lowered memory is exported and imported as
  `<name>#pagesize=<ps>` (e.g. `mem#pagesize=1`), its size beside it as `<name>#pages`: a host reads
  `exports['mem#pagesize=1']`, and a native 64 KiB-page importer does not link to it, as the
  proposal requires. Shared custom-page memories are refused.
- **Source line and caret under text diagnostics**, as upstream's tools print them:
  `formatErrors(list, ErrorFormat.Long, source)`, used by the `wat2wasm` and `wasm-opt` CLIs. The
  caret underlines the whole token (new optional `Location.endColumn`), and points at an unknown
  operator itself, not the `(` before it.
- `formatLocation`; the `wat2wasm` options `validate` and `features`.

### Changed

- **`wasm-opt` validates its input** (`validate`, default true; `--no-validate` skips both input
  and output checks, as upstream's `--no-validation`). An invalid module is refused as `input module
  is not valid:` with located diagnostics, where it was optimized and then reported as an optimizer
  failure. A WAT input is validated as text, so its errors carry `line:col` and the source line.

### Fixed

- **Optimization emitted INVALID modules around `br_on_*`**: a value on the stack under a
  `br_on_cast` (any `br_on_*`) that a later instruction consumes was spilled at every `-O` level,
  and at `-O3` `Inlining` moved a `br_on` operand, or a multi-result operand, into its wrapper
  block. The output failed to validate — loud, never silently wrong.
- **`--flatten` emitted invalid modules around `struct.new_desc`**: allocations are now typed
  exact in a module that uses custom descriptors or exact types, as the proposal types them.
- **The validator took no label by name**: `(block $l (br $l))` from the text parser threw "var is
  not resolved", for every label kind.
- `wasm-opt -o -` (stdout) was refused as a missing output path; a bad `wasm-opt` argument printed
  a stack trace.

## 1.7.2

A patch release. **`wasm2wat` prints the text upstream `wasm2wat` and `wasm-tools` print**, and one
validator gap is closed. No valid module's bytes change; nothing is removed or renamed.

⚠️ **The text `wasm2wat` prints changes for nearly every module** — references by name and the
folded layout below. If you compare `wasm2wat` output against saved text, expect it to move once.
Assembling that text gives the same bytes as before.

### Changed — `wasm2wat` text

- **A reference prints its target's name** where the definition has one: `call $f`,
  `global.get $g`, `(type $sig)`, `(ref null $pair)`, `struct.get $pair $left`, `memory.init $m $d`,
  exports, `start`, element and data segments — where it printed indices (`call 15` beside
  `(func $f …)`). A name that two entities of one index space would share is never used, so the
  text always assembles back to the same module. Only `wasm2wat` does this: the compat API's
  `toText()` of text you parsed keeps the indices you wrote. New writer option
  `WriteWatOptions.namedReferences`.
- **Folded output puts each sibling expression and each operand on its own line**, with a newline
  after `(then`, `(else`, `(do` and `(catch`, as upstream and wasm-tools do. It ran them together:
  `(i32.const 0) (i32.const 1)) (i32.store …`.
- **An unnamed block, loop, `if` or `try_table` carries `;; label = @N` in folded output**, as it
  always did in linear output — so a branch's `(;@N;)` points at something the text shows.
- **A declaration's constant expression is one line**, folded and linear:
  `(global $g i32 (i32.add (global.get $b) (i32.const 8)))`, as wasm-tools prints it.
- **An empty offset or element item prints `(offset)` / `(item)`.** It printed nothing, so an active
  segment with an empty offset read back as a PASSIVE one, and an empty item was dropped. (Such
  modules are invalid; the text now says what the binary holds.)
- **The LAYOUT changes reach the compat printer too** (added after release, 2026-09-30, reported by
  the wasmtk team): `compat/wabt` `readWasm(bytes).toText()` prints one expression per line and
  `;; label = @N` after each unnamed `block` / `loop` / `if` / `try_table`, with either
  `readDebugNames` setting. Its tokens are unchanged — named references stay `wasm2wat`-only, as
  above — but code that reads the printed text line by line, or compares it against saved text,
  sees it move once.

### Fixed — validation

- **`array.new_default` requires an element type with a default.** `array.new_default` of a
  `(ref $t)` array validated; wasm-tools and V8 reject it, and now so does `wasm-validate`.

## 1.7.1

A patch release: **a memory or table limit above 2^32-1 is invalid, not unencodable.** It
fixes item 1 of the wasmtk team's report of 2026-09-29 (against 1.7.0).

### Fixed — behaviour

- **Every memory and table limit is a u64 in the binary**, as Wasm 3.0 specifies, whatever the
  index type. `(memory 0x1_0000_0000)` or `(table 0x1_0000_0000 funcref)` used to fail in the
  encoder (`toBinary`, `wat2wasm`: "u32 LEB128 out of range"). Now it is written as given and
  `wasm-validate` rejects it as invalid, as `memory.wast` and `table.wast` expect and wasm-tools
  does. Reading such a limit gives the same verdict, where it said malformed ("integer too large").
  No valid module's bytes change.
- **A 32-bit memory with 1-byte pages is capped at 2^32-1 pages** (`memory_max.wast`, from the
  custom-page-sizes proposal). `(memory 0x1_0000_0000 (pagesize 1))` validated.

Not changed, and reported with it: a branch hint before an instruction that is not a branch
(`i32.eq`) is already rejected by `wasmValidate` ("invalid target"). `toBinary` encodes without
validating, as upstream's does.

## 1.7.0

A minor release with **one breaking change**: the package no longer reaches upstream binaryen.
It adds the **custom-descriptors** proposal, fixes every item in the wasmtk team's report of
2026-09-28, and adds `wasm-opt --converge` and the three minify passes.

binaryang now has **no external dependencies** beyond the standard Node and Deno packages, and
calls no external tool: its reader, validator, writers, text tools and optimizer are entirely its
own TypeScript. Upstream tools are used only by the repository's tests and its separate comparison
suite.

### Breaking

- **`@jrmarcum/binaryang/interop` is removed**, with the hybrid mode that used it:
  `Module.optimize(flags, hybridMode)` no longer takes `hybridMode`, and `wasm-opt --hybrid` is
  refused ("removed in 1.7.0"). Both handed optimization to an installed upstream `wasm-opt`. To
  compare against upstream, run upstream `wasm-opt` directly. The `compat/*` APIs are unchanged —
  they reproduce upstream's API shapes without loading upstream.
- **The Binaryen IR gains custom-descriptors shapes** (`./ir/binaryen-ts`, `./ir/wabt-ts`): a new
  expression kind `ref.get_desc` (`RefGetDescExpr`), so an exhaustive `switch` over kinds needs a
  case; an optional `desc` operand on `StructNewExpr`, `RefCastExpr` and `BrOnExpr`, and
  `BrOnOp.CastDescEq` / `CastDescEqFail`; `HeapTypeRef` gains `ExactHeap` (`kind: 'exact'`), with
  `heapExact`, `isExactHeap`, `mapHeapVar` and `heapTypeText`; `TypeEntryBase` gains `describes?`
  and `descriptor?`; a function import may be `exact`.

### Added

- **The custom-descriptors proposal**, behind a new `customDescriptors` feature (off by default,
  on in `allFeatures`): exact heap types `(exact $t)` and exact function imports;
  `(describes $x)` / `(descriptor $y)` type clauses; `struct.new_desc`,
  `struct.new_default_desc`, `ref.get_desc`, `ref.cast_desc_eq`, `br_on_cast_desc_eq` and
  `br_on_cast_desc_eq_fail` — through `wat2wasm`, `wasm2wat`, `wasm-validate` and the optimizer.
  Under the feature, allocations are exact and `br_on_cast`'s cast types need only share a
  hierarchy, as the proposal specifies. Measured on the proposal's testsuite: every `assert_return`
  (271), `assert_trap` (213), `assert_invalid` (157) and `assert_malformed` (127) passes.
- **`wasm-opt --converge` / `-c`** and `optimizeToConvergence` (`./passes`): the pass schedule in
  rounds until one saves under 0.1%, keeping the smallest round. Opt-in, as upstream's.
- **`--minify-imports`, `--minify-imports-and-exports`,
  `--minify-imports-and-exports-and-modules`** — upstream's three passes, with maps identical to
  `wasm-opt` 132's. Opt-in: a renamed interface is a contract change the host applies from the map
  (printed to stdout; `minifyImportsAndExports`, `formatMinifyMap`, `takeMinifyMap` in
  `./passes`).
- **`wasm-opt -S` emits WAT** from the optimized module. It needed `--hybrid` before.
- `allFeatures`, `defaultFeatures` and `Features` are exported from `./wasm-validate` and
  `./core/wabt-ts` (wasmtk item 2).

### Fixed — reported by wasmtk (2026-09-28)

1. A named heap type inside an inline `call_indirect` / `return_call_indirect` signature is
   resolved.
2. The feature exports above.
3. `compat/binaryen`'s `Module.validate()` validates — `1` valid, `0` invalid with the reasons on
   stderr, as upstream. It returned `1` for any module.
4. `@name` placement is checked (after a binding id; once per module), and a branch hint is refused
   when duplicated, outside a function, or on anything but an `if` / `br_if`.
5. `(memory (pagesize N) (data …))` parses, and custom descriptors (above).

### Fixed — bytes move toward the spec

- **Folded text no longer drops operands.** A folded instruction written with more children than
  it takes — `(struct.new_default $s (struct.new $s))`, a void call inside another call's
  parentheses — dropped the extras; they are now emitted ahead of it, as the grammar says. A folded
  `br_on_cast` carrying a value lost its reference the same way.
- **A branch hint before a folded instruction** is recorded at the instruction, as wasm-tools
  records it, not at the expression's first byte.
- **An inline-data memory writes its maximum** (`(memory m m)`, as the spec abbreviation says); it
  wrote none, so the memory could grow.
- **The text-form section** of a module where a multi-value producer feeds a fold changes (3 of
  421 corpus files); the printed text does not.

### Fixed — behaviour

- `struct.new_default` refuses a struct with a non-defaultable field; it validated.
- `wat2wasm` refuses `function` where `func` is meant (`(module (function $f))`, an import or
  export of kind `function`), as upstream and wasm-tools do.
- `parseF32Literal` / `parseF64Literal` (`core/literal.ts`) agree with `wat2wasm` bit for bit: `0x1.5`,
  `1_000.5`, values past bit 52, f32 decimals and `1e39` were wrong; an overflowing finite literal
  is an error, and trailing junk is refused.
- `wat2wasm` explains a limit past its index type with the validator's message.
- `wasm-objdump -d` alone no longer prints section headers; `-h -d` prints both.
- `Flatten` handles value-carrying `br` / `br_if` / `br_table`, multi-value, stack-form code and
  legacy `try`; it refuses only `br_on_*` and `try_table`, as upstream does. Three silent defects
  went with it (a lost trap, an invalid block, a discarded stack value). ⚠️ `flattenFunction` gains
  an optional `tagParams` argument.

## 1.6.1

A patch release: **the CLI runs from JSR.**

- `deno run -A jsr:@jrmarcum/binaryang <command>`, as the README documents it, printed nothing and
  exited 0 on every published version. The package root (`.`) was a module with no dispatcher. It is
  `main.ts` now — the CLI — and it runs its dispatcher only as the program's entry, so importing the
  root runs nothing. The root still exports nothing a library needs; every library subpath is
  unchanged.
- The tools' docs showed per-tool commands (`jsr:@jrmarcum/binaryang/wasm-validate …`) that also did
  nothing. They show the root's form now: `deno run -A jsr:@jrmarcum/binaryang wasm-validate …`.
- The release preflight now runs the package root as a user does — `--help`, `--version`, a
  command, and an import — and refuses to release if it is not the CLI.

It carries none of the work on `main` since 1.6.0 (new passes, fixes): that is the next release.
It contains none of the items in wasmtk's letter of 2026-09-28.

## 1.6.0

A minor release with **breaking changes**: the two IRs converged into one, and binaryen-ts's own
binary decoder and encoder are gone. Every tool and API now reads WebAssembly with one reader and
writes it with one writer (wabt-ts's). If you use only the tools (`wat2wasm`, `wasm2wat`,
`wasm-opt`, …) or the `compat` APIs, nothing you call has moved.

### Migrating

- **`@jrmarcum/binaryang/binary` and `@jrmarcum/binaryang/encoder` are removed.** They exported
  `parseWasm` and `encodeWasm`, which were binaryen-ts's own decoder and encoder. To read a binary into the Binaryen IR, use
  `readBinary` from `@jrmarcum/binaryang/compat/binaryen` (the IR is `module._inner`); to write
  one, `module.emitBinary()`, or `toBinary()` from `@jrmarcum/binaryang/api`.
- **The Binaryen IR (`./ir/binaryen-ts`) has wabt-ts's record shapes.** The main renames:
  - `WasmFunction.params` / `.results` → `sig`; `WasmTag.params` → `sig`;
    `WasmModule.heapTypes` → `types`, `ModuleBuilder.addHeapType` → `addType`;
  - an import embeds its entity (`{ kind: ExternalKind.Func, module, field, func }`), and
    `WasmExport` has `kind: ExternalKind` and `var`;
  - tables and memories hold a `Limits` (`bigint` sizes; `max` absent when unbounded);
  - data and element segments, constant expressions (`RegionExpr`), and region bodies take
    wabt-ts's shapes;
  - `ValType`'s values are the wire bytes; a heap type is a `HeapTypeRef`;
  - an alignment is in bytes; `start` is a `Var`.
- **The wabt-ts IR (`./ir/wabt-ts`)**: `funcs` / `elemSegments` / `customs` → `functions` /
  `elements` / `customSections`; `numFuncImports` and its siblings → `countImports(m, kind)`;
  `Func.body` is a `RegionExpr`, `Func.locals` holds every slot; a module read from a binary names
  every entity.

### Changed

- `wasm2wat` keeps each instruction's written form. `wat2wasm` records it in a
  `binaryang.text-form` custom section (`--no-text-form` omits the section, giving upstream's bytes).
- `wat2wasm` writes a `name` section. `wasm2wat` no longer invents names unless you pass
  `--generate-names`.
- `wasm-opt` removes dead functions at every `-O` level, as upstream does.
- `wasm2wat` prints a tag's type use, `(tag (type N) (param …))`, as upstream does.
- `wat2wasm` accepts `(import "M" "t" (tag (type $t)))`, and writes `(@metadata.code.NAME "…")`
  as a `metadata.code.NAME` section.

### Fixed

- `wasm-opt` no longer changes what a module does in several cases, including a silent `-O2`
  miscompile that shipped in 1.5.4. Each spec-testsuite invocation now behaves the same before and
  after optimization, SIMD included.
- `wasm-opt` no longer emits invalid modules for block parameters, for several unreachable-code
  shapes, or with `--flatten`. Flatten either produces a valid module or names what it does not
  support.
- Modules with more than one table are written and optimized.
- A tag keeps the type it named when several function types are identical.
- `Module.toWat()` prints valid WAT, and hybrid mode (`optimize(…, true)`, `wasm-opt --hybrid`)
  works.
- Relaxed SIMD is read, optimized and written.

### Now refused

These were accepted before and are invalid:

- a bare `ref` / `func` / `extern` value type (`(local ref i32)`);
- a `catch` after `catch_all` in a legacy `try` (V8 refuses it too);
- a tag whose type index does not exist;
- a function declaring more than 1,000,000 locals.
