// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Divergence CL7 (owner, 2026-11-05: upstream's flags and lines): the details lines we print are
// upstream wabt 1.0.41's `wasm-objdump -x` lines, character for character. The expected text below
// is the oracle's output for the same modules (assembled by upstream `wat2wasm --debug-names`).
// They were `-> ()` / `-> (i32)`, `sig=?`, `<$add>`, `mutable` with no value, limits without their
// maximum or `i64`, and exports without the function's name.
//
// CL7's second part (open-work 50, 2026-11-30): every other section — Table, Memory, Tag, Global,
// Start, DataCount, Elem, Code, Data, and the name, target_features, linking and reloc.* customs —
// against the same oracle on the bytes OUR wat2wasm writes. Upstream's quirks are its lines and
// are kept; the one deliberate difference, a v128 global's init, has its own test.

import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { assertEquals } from '@std/assert';

import { wat2wasm } from '../../../src/tools/wat2wasm.ts';
import { wasmObjdump } from '../../../src/tools/wasm-objdump.ts';
import { allFeatures } from '../../../src/core/feature.ts';

const details = (wat: string): string[] =>
  detailsOf(wat2wasm(wat, { features: allFeatures() }).binary);
const detailsOf = (bytes: Uint8Array): string[] => {
  const text = wasmObjdump(bytes, { headers: false, details: true }).text;
  return text.split('\n').slice(text.split('\n').indexOf('Section Details:') + 2)
    .filter((l) => l !== '');
};

describe('CL7 — wasm-objdump -x prints upstream’s lines', () => {
  it('types, imports of every kind, functions and exports, with a name section', () => {
    const wat = `(module
      (type $t0 (func (param i32 i64) (result i32)))
      (type $t1 (func))
      (type $t2 (func (param f32) (result f64 i32)))
      (import "env" "imp" (func $imp (type $t1)))
      (import "env" "imp2" (func (type $t0)))
      (import "env" "tab" (table 2 10 funcref))
      (import "env" "tab2" (table i64 1 externref))
      (import "env" "mem" (memory 1 4))
      (import "env" "mem64" (memory i64 2))
      (import "env" "g" (global $g (mut i32)))
      (import "env" "g2" (global f64))
      (import "env" "tg" (tag (param i32)))
      (func $add (type $t0) (i32.add (local.get 0) (i32.wrap_i64 (local.get 1))))
      (func (type $t1))
      (func $three (type $t2) (f64.const 0) (i32.const 1))
      (export "add" (func $add))
      (export "anon" (func 3))
      (export "gexp" (global $g))
      (export "m" (memory 0))
      (export "t" (table 0))
      (export "ex" (tag 0)))`;
    assertEquals(details(wat), [
      'Type[4]:',
      ' - type[0] (i32, i64) -> i32',
      ' - type[1] () -> nil',
      ' - type[2] (f32) -> (f64, i32)',
      ' - type[3] (i32) -> nil',
      'Import[9]:',
      ' - func[0] sig=1 <imp> <- env.imp',
      ' - func[1] sig=0 <env.imp2> <- env.imp2',
      ' - table[0] type=funcref initial=2 max=10 <- env.tab',
      ' - table[1] type=externref initial=1 i64 <- env.tab2',
      ' - memory[0] pages: initial=1 max=4 <- env.mem',
      ' - memory[1] pages: initial=2 i64 <- env.mem64',
      ' - global[0] i32 mutable=1 <- env.g',
      ' - global[1] f64 mutable=0 <- env.g2',
      ' - tag[0] sig=3 <env.tg> <- env.tg',
      'Function[3]:',
      ' - func[2] sig=0 <add>',
      ' - func[3] sig=1 <anon>',
      ' - func[4] sig=2 <three>',
      'Export[6]:',
      ' - func[2] <add> -> "add"',
      ' - func[3] <anon> -> "anon"',
      ' - global[0] -> "gexp"',
      ' - memory[0] -> "m"',
      ' - table[0] -> "t"',
      ' - tag[0] -> "ex"',
      'Code[3]:',
      ' - func[2] size=8 <add>',
      ' - func[3] size=2 <anon>',
      ' - func[4] size=13 <three>',
      'Custom:',
      ' - name: "name"',
      ' - func[0] <imp>',
      ' - func[2] <add>',
      ' - func[4] <three>',
      ' - type[0] <t0>',
      ' - type[1] <t1>',
      ' - type[2] <t2>',
      ' - global[0] <g>',
    ]);
  });

  it('shared and custom-page-size memories; the last export names a function', () => {
    const wat = `(module
      (import "a" "f" (func (param i32)))
      (import "a" "m" (memory 1 2 shared))
      (import "a" "p" (memory 3 (pagesize 1)))
      (import "a" "t" (tag (param i64 f32)))
      (func (export "first") (export "second") (result i32 i64) (i32.const 0) (i64.const 0))
      (func (export "g") (param i32) (local.get 0) (call 0))
      (func))`;
    assertEquals(details(wat), [
      'Type[4]:',
      ' - type[0] (i32) -> nil',
      ' - type[1] (i64, f32) -> nil',
      ' - type[2] () -> (i32, i64)',
      ' - type[3] () -> nil',
      'Import[4]:',
      ' - func[0] sig=0 <a.f> <- a.f',
      ' - memory[0] pages: initial=1 max=2 shared <- a.m',
      ' - memory[1] pages: initial=3 (pagesize 1) <- a.p',
      ' - tag[0] sig=1 <a.t> <- a.t',
      'Function[3]:',
      ' - func[1] sig=2 <second>',
      ' - func[2] sig=0 <g>',
      ' - func[3] sig=3',
      'Export[3]:',
      ' - func[1] <second> -> "first"',
      ' - func[1] <second> -> "second"',
      ' - func[2] <g> -> "g"',
      'Code[3]:',
      ' - func[1] size=6 <second>',
      ' - func[2] size=6 <g>',
      ' - func[3] size=2',
      'Custom:',
      ' - name: "name"',
      'Custom:',
      ' - name: "binaryang.text-form"',
    ]);
  });
});

describe('CL7, second part — every section, as upstream prints it (open-work 50)', () => {
  it('tables, memories, a tag, globals of each init form, start, elements, code, data, customs', () => {
    const wat = `(module $m
      (type $t (func (param i32) (result i32)))
      (import "env" "g" (global $ig i32))
      (import "env2" "f" (func $imp (type $t)))
      (table $tab 2 10 funcref)
      (table $t2 1 externref)
      (memory $mem 1 2)
      (global $g (mut i32) (i32.const 42))
      (global $g2 i64 (i64.const -1))
      (global $g3 i32 (global.get $ig))
      (global $g4 funcref (ref.func $add))
      (global $g5 f32 (f32.const 1.5))
      (global $g6 f64 (f64.const -2.25))
      (tag $e (param i32))
      (export "add" (func $add))
      (export "mem" (memory $mem))
      (start $st)
      (elem (i32.const 0) $add $st)
      (elem $p funcref (ref.func $add) (ref.null func))
      (elem declare func $add)
      (elem (table $tab) (i32.const 1) func $st)
      (func $add (type $t) (local i64 i64 f32) (i32.add (local.get 0) (i32.const 1)))
      (func $st)
      (data (i32.const 8) "hello\\00world, this is a longer data segment!")
      (data $pass "passive")
      (@custom "my.custom" "abc")
    )`;
    assertEquals(details(wat), [
      'Type[3]:',
      ' - type[0] (i32) -> i32',
      ' - type[1] (i32) -> nil',
      ' - type[2] () -> nil',
      'Import[2]:',
      ' - global[0] i32 mutable=0 <- env.g',
      ' - func[0] sig=0 <imp> <- env2.f',
      'Function[2]:',
      ' - func[1] sig=0 <add>',
      ' - func[2] sig=2 <st>',
      'Table[2]:',
      ' - table[0] type=funcref initial=2 max=10 <tab>',
      ' - table[1] type=externref initial=1 <t2>',
      'Memory[1]:',
      ' - memory[0] pages: initial=1 max=2',
      'Tag[1]:',
      ' - tag[0] sig=1',
      'Global[6]:',
      ' - global[1] i32 mutable=1 <g> - init i32=42',
      ' - global[2] i64 mutable=0 <g2> - init i64=-1',
      ' - global[3] i32 mutable=0 <g3> - init global=0 <ig>',
      ' - global[4] funcref mutable=0 <g4> - init ref.func:1 <add>',
      ' - global[5] f32 mutable=0 <g5> - init f32=0x1.8p+0',
      ' - global[6] f64 mutable=0 <g6> - init f64=-0x1.2p+1',
      'Export[2]:',
      ' - func[1] <add> -> "add"',
      ' - memory[0] -> "mem"',
      'Start:',
      ' - start function: 2 <st>',
      'Elem[4]:',
      ' - segment[0] flags=0 table=0 count=2 - init i32=0',
      '  - elem[0] = ref.func:1 <add>',
      '  - elem[1] = ref.func:2 <st>',
      ' - segment[1] flags=5 table=0 count=2',
      '  - elem[0] = ref.func:1 <add>',
      '  - elem[1] = ref.null funcref',
      ' - segment[2] flags=3 table=0 count=1',
      '  - elem[0] = ref.func:1 <add>',
      ' - segment[3] flags=0 table=0 count=1 - init i32=1',
      '  - elem[1] = ref.func:2 <st>',
      'Code[2]:',
      ' - func[1] size=11 <add>',
      ' - func[2] size=2 <st>',
      'Data[2]:',
      ' - segment[0] memory=0 size=43 - init i32=8',
      '  - 0000008: 6865 6c6c 6f00 776f 726c 642c 2074 6869  hello.world, thi',
      '  - 0000018: 7320 6973 2061 206c 6f6e 6765 7220 6461  s is a longer da',
      '  - 0000028: 7461 2073 6567 6d65 6e74 21              ta segment!',
      ' - segment[1] <pass> passive size=7',
      '  - 0000008: 7061 7373 6976 65                        passive',
      'Custom:',
      ' - name: "my.custom"',
      'Custom:',
      ' - name: "name"',
      ' - module <m>',
      ' - func[0] <imp>',
      ' - func[1] <add>',
      ' - func[2] <st>',
      ' - type[0] <t>',
      ' - table[0] <tab>',
      ' - table[1] <t2>',
      ' - memory[0] <mem>',
      ' - global[0] <ig>',
      ' - global[1] <g>',
      ' - global[2] <g2>',
      ' - global[3] <g3>',
      ' - global[4] <g4>',
      ' - global[5] <g5>',
      ' - global[6] <g6>',
      ' - elemseg[1] <p>',
      ' - dataseg[1] <pass>',
      ' - tag[0] <e>',
    ]);
  });

  it('a 64-bit offset, an extended constant, local names, and offsets carried as upstream carries them', () => {
    // Data segment 2's offset is a `global.get`: upstream dumps its bytes from the LAST constant
    // offset (segment 1's 0), as it does a passive segment's (the test above: `0000008`).
    const wat = `(module (import "e" "gi" (global $gi i32))
      (table 1 funcref (ref.func $f))
      (table $t1 3 externref)
      (memory i64 1)
      (memory $m2 1)
      (global $n externref (ref.null extern))
      (global $x i32 (i32.add (i32.const 1) (i32.const 2)))
      (global $gq i64 (i64.const 7))
      (elem (table $t1) (i32.const 0) externref (ref.null extern))
      (elem $e2 externref (ref.null extern) (ref.null extern))
      (elem (i32.const 0) funcref (ref.func $f))
      (elem (i32.const 0) func)
      (func $f (param $p i32) (local $l i64) (block $lab (br $lab)))
      (data (memory 0) (i64.const 16) "ab")
      (data (memory $m2) (i32.const 0) "")
      (data (memory $m2) (global.get $gi) "xyz")
      (global $gi2 i32 (i32.const 5))
    )`;
    assertEquals(details(wat), [
      'Type[1]:',
      ' - type[0] (i32) -> nil',
      'Import[1]:',
      ' - global[0] i32 mutable=0 <- e.gi',
      'Function[1]:',
      ' - func[0] sig=0 <f>',
      'Table[2]:',
      ' - table[0] type=funcref initial=1',
      ' - table[1] type=externref initial=3 <t1>',
      'Memory[2]:',
      ' - memory[0] pages: initial=1 i64',
      ' - memory[1] pages: initial=1',
      'Global[4]:',
      ' - global[1] externref mutable=0 <n> - init ref.null externref',
      ' - global[2] i32 mutable=0 <x> - init (i32.const 1, i32.const 2, i32.add)',
      ' - global[3] i64 mutable=0 <gq> - init i64=7',
      ' - global[4] i32 mutable=0 <gi2> - init i32=5',
      'Elem[4]:',
      ' - segment[0] flags=6 table=1 count=1 - init i32=0',
      '  - elem[0] = ref.null externref',
      ' - segment[1] flags=5 table=0 count=2',
      '  - elem[0] = ref.null externref',
      '  - elem[1] = ref.null externref',
      ' - segment[2] flags=4 table=0 count=1 - init i32=0',
      '  - elem[0] = ref.func:0 <f>',
      ' - segment[3] flags=0 table=0 count=0 - init i32=0',
      'Code[1]:',
      ' - func[0] size=9 <f>',
      'Data[3]:',
      ' - segment[0] memory=0 size=2 - init i64=16',
      '  - 0000010: 6162                                     ab',
      ' - segment[1] memory=1 size=0 - init i32=0',
      ' - segment[2] memory=1 size=3 - init global=0 <gi>',
      '  - 0000000: 7879 7a                                  xyz',
      'Custom:',
      ' - name: "name"',
      ' - func[0] <f>',
      ' - func[0] local[0] <p>',
      ' - func[0] local[1] <l>',
      ' - table[1] <t1>',
      ' - memory[1] <m2>',
      ' - global[0] <gi>',
      ' - global[1] <n>',
      ' - global[2] <x>',
      ' - global[3] <gq>',
      ' - global[4] <gi2>',
      ' - elemseg[1] <e2>',
    ]);
  });

  it('an object file: the linking symbols name entities, relocations name symbols', () => {
    // The table's name comes from the linking section's symbol table, as upstream's prepass sets it.
    const bytes = readFileSync(
      new URL('../../binaryen-ts/tools/fixtures/bundle/mathlib_zig.wasm', import.meta.url),
    );
    assertEquals(detailsOf(new Uint8Array(bytes)), [
      'Type[2]:',
      ' - type[0] () -> i32',
      ' - type[1] (i32) -> i32',
      'Function[4]:',
      ' - func[0] sig=0 <call_count>',
      ' - func[1] sig=0 <label_len>',
      ' - func[2] sig=0 <label_ptr>',
      ' - func[3] sig=1 <square_at>',
      'Table[1]:',
      ' - table[0] type=funcref initial=1 max=1 <__indirect_function_table>',
      'Memory[1]:',
      ' - memory[0] pages: initial=2',
      'Global[1]:',
      ' - global[0] i32 mutable=1 <__stack_pointer> - init i32=66608',
      'Export[5]:',
      ' - memory[0] -> "memory"',
      ' - func[0] <call_count> -> "call_count"',
      ' - func[1] <label_len> -> "label_len"',
      ' - func[2] <label_ptr> -> "label_ptr"',
      ' - func[3] <square_at> -> "square_at"',
      'Code[4]:',
      ' - func[0] size=11 <call_count>',
      ' - func[1] size=4 <label_len>',
      ' - func[2] size=8 <label_ptr>',
      ' - func[3] size=38 <square_at>',
      'Data[2]:',
      ' - segment[0] <.rodata> memory=0 size=32 - init i32=1024',
      '  - 0000400: 7a69 6720 7361 7973 2068 6900 0100 0000  zig says hi.....',
      '  - 0000410: 0400 0000 0900 0000 1000 0000 1900 0000  ................',
      ' - segment[1] <.bss> memory=0 size=4 - init i32=1056',
      '  - 0000420: 0000 0000                                ....',
      'Custom:',
      ' - name: "linking"',
      '  - symbol table [count=8]',
      '   - 0: F <call_count> func=0 [ binding=global vis=default ]',
      '   - 1: F <label_len> func=1 [ binding=global vis=default ]',
      '   - 2: F <label_ptr> func=2 [ binding=global vis=default ]',
      '   - 3: F <square_at> func=3 [ binding=global vis=default ]',
      '   - 4: T <__indirect_function_table> table=0 [ binding=global vis=hidden ]',
      '   - 5: D <.Lmathlib.calls> segment=1 offset=0 size=4 [ binding=local vis=default ]',
      '   - 6: D <.L__anon_187> segment=0 offset=0 size=12 [ binding=local vis=default ]',
      '   - 7: D <.L__anon_209> segment=0 offset=12 size=20 [ binding=local vis=default ]',
      '  - segment info [count=2]',
      '   - 0: .rodata p2align=2 [ ]',
      '   - 1: .bss p2align=2 [ ]',
      'Custom:',
      ' - name: "reloc.CODE"',
      '  - relocations for section: 6 (Code) [5]',
      '   - R_WASM_MEMORY_ADDR_LEB offset=0x000007(file=0x000077) symbol=5 <.Lmathlib.calls>',
      '   - R_WASM_MEMORY_ADDR_SLEB offset=0x000015(file=0x000085) symbol=6 <.L__anon_187>',
      '   - R_WASM_MEMORY_ADDR_LEB offset=0x000023(file=0x000093) symbol=5 <.Lmathlib.calls>',
      '   - R_WASM_MEMORY_ADDR_LEB offset=0x00002d(file=0x00009d) symbol=5 <.Lmathlib.calls>',
      '   - R_WASM_MEMORY_ADDR_LEB offset=0x00003c(file=0x0000ac) symbol=7 <.L__anon_209>',
      'Custom:',
      ' - name: "name"',
      ' - module <mathlib_zig.wasm>',
      ' - func[0] <call_count>',
      ' - func[1] <label_len>',
      ' - func[2] <label_ptr>',
      ' - func[3] <square_at>',
      ' - global[0] <__stack_pointer>',
      ' - dataseg[0] <.rodata>',
      ' - dataseg[1] <.bss>',
      'Custom:',
      ' - name: "target_features"',
      '  - [+] bulk-memory-opt',
      '  - [+] call-indirect-overlong',
      '  - [+] extended-const',
      '  - [+] multivalue',
      '  - [+] mutable-globals',
      '  - [+] nontrapping-fptoint',
      '  - [+] sign-ext',
    ]);
  });

  it("a v128 global: the line upstream's PrintInitExpr has for it, not a stale type left by the expression before it", () => {
    const lines = details(`(module (global $v v128 (v128.const i32x4 1 2 3 4)))`);
    assertEquals(
      lines.find((l) => l.startsWith(' - global[0]')),
      ' - global[0] v128 mutable=0 <v> - init v128=0x00000001 0x00000002 0x00000003 0x00000004 ',
    );
  });

  it("a subnormal float is normalized, as upstream's WriteHex does", () => {
    const lines = details(
      `(module (global f32 (f32.const 0x1p-149)) (global f64 (f64.const -0x1p-1074))
      (global f32 (f32.const nan:0x200000)) (global f64 (f64.const -inf)) (global f32 (f32.const 0x1.4p-130)))`,
    );
    assertEquals(lines.filter((l) => l.startsWith(' - global')), [
      ' - global[0] f32 mutable=0 - init f32=0x1.p-149',
      ' - global[1] f64 mutable=0 - init f64=-0x1.p-1074',
      ' - global[2] f32 mutable=0 - init f32=nan:0x200000',
      ' - global[3] f64 mutable=0 - init f64=-inf',
      ' - global[4] f32 mutable=0 - init f32=0x1.4p-130',
    ]);
  });
});

describe('GC initial values have names of their own', () => {
  it('one instruction or several, never <INVALID>', () => {
    // Was: `<INVALID>` for each of the first three, `struct.new` for a `_default` in a list.
    const lines = details(`(module
      (type $s (struct (field i32)))
      (type $e (struct))
      (type $a (array i32))
      (global (ref $s) (struct.new_default $s))
      (global (ref $e) (struct.new $e))
      (global (ref $a) (array.new_fixed $a 0))
      (global (ref $s) (struct.new $s (i32.const 1)))
      (global (ref $a) (array.new_default $a (i32.const 3)))
      (global (ref $a) (array.new $a (i32.const 7) (i32.const 3))))`);
    assertEquals(
      lines.filter((l) => l.startsWith(' - global')).map((l) => l.slice(l.indexOf('init '))),
      [
        'init (struct.new_default)',
        'init (struct.new)',
        'init (array.new_fixed)',
        'init (i32.const 1, struct.new)',
        'init (i32.const 3, array.new_default)',
        'init (i32.const 7, i32.const 3, array.new)',
      ],
    );
  });
});

describe('CL8 — the -h table is upstream’s, line for line', () => {
  it('names, widths, start:, a data count, custom names, the blank lines', () => {
    // Was: the lower-case name padded to 14, no `start:`, the custom name in the name column, no
    // leading blank line or `module name:`, and a blank line after the table.
    const wat = `(module $m
      (memory 1)
      (func $st)
      (func (export "f") (param i32) (result i32) (local.get 0))
      (start $st)
      (data $p "abc")
      (func (data.drop $p))
      (@custom "my.custom" "abc"))`;
    const bytes = wat2wasm(wat, { features: allFeatures() }).binary;
    assertEquals(wasmObjdump(bytes, { filename: 'h.wasm' }).text.split('\n'), [
      '',
      'h.wasm:\tfile format wasm 0x1',
      'module name: <m>',
      '',
      'Sections:',
      '',
      '     Type start=0x0000000a end=0x00000013 (size=0x00000009) count: 2',
      ' Function start=0x00000015 end=0x00000019 (size=0x00000004) count: 3',
      '   Memory start=0x0000001b end=0x0000001e (size=0x00000003) count: 1',
      '   Export start=0x00000020 end=0x00000025 (size=0x00000005) count: 1',
      '    Start start=0x00000027 end=0x00000028 (size=0x00000001) start: 0',
      'DataCount start=0x0000002a end=0x0000002b (size=0x00000001) count: 1',
      '     Code start=0x0000002d end=0x0000003c (size=0x0000000f) count: 3',
      '     Data start=0x0000003e end=0x00000044 (size=0x00000006) count: 1',
      '   Custom start=0x00000046 end=0x00000053 (size=0x0000000d) "my.custom"',
      '   Custom start=0x00000055 end=0x00000074 (size=0x0000001f) "name"',
    ]);
  });
});
