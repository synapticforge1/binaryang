# Third-party notices: test and benchmark material

binaryang's published packages (JSR, and the npm build of `src/`) contain no third-party code
beyond what [NOTICE.md](NOTICE.md) attributes. This file covers something else: compiled modules
**committed to this repository for testing**. They are never published (`jsr.json` excludes
`benches/**` and `tests/**`; the npm package is built from `src/` only). A compiler links parts of
its own runtime and libraries into what it emits, so each of these modules carries code under its
toolchain's license, reproduced or cited below as that license requires.

The workload and fixture SOURCES beside them are binaryang's own (MIT, see `LICENSE-MIT`).

## Which files

| files                                                                                       | producer                                   | third-party code inside                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------- |
| `benches/browser-opt/modules64/emcc-o2-wasm64.wasm`, `emcc-o2-program-wasm64.wasm`          | Emscripten 6.0.13                          | Emscripten runtime; musl libc; dlmalloc                       |
| `benches/browser-opt/modules64/emcc-o2-program-wasm64.cjs`                                  | Emscripten 6.0.13                          | Emscripten's JavaScript glue (generated from its JS library)  |
| `benches/browser-opt/modules/rust-*.wasm`, `modules64/rust-release-wasm64.wasm`             | rustc                                      | Rust standard library                                         |
| `tests/binaryen-ts/tools/fixtures/bundle/strbin_rust.wasm`, `strlib_rust.wasm`              | rustc (`wasm32-wasip1`)                    | Rust standard library; wasi-libc (includes musl)              |
| `benches/browser-opt/modules/zig-*.wasm`, `modules64/zig-releasefast-wasm64.wasm`, `tests/binaryen-ts/tools/fixtures/bundle/mathlib_zig.wasm` | Zig                                        | Zig standard library and compiler-rt                          |
| `benches/browser-opt/modules/tinygo-opt1.wasm`, `tinygo-optz.wasm`                          | TinyGo 0.45.0                              | TinyGo runtime; Go standard library (`sort`)                  |

Where a component is offered under a choice of licenses, the MIT license is the one relied on here.
Code under the Apache License 2.0 WITH LLVM-exception (compiler-rt, parts of wasi-libc) needs no
notice in compiled form, by that exception; the Apache-2.0 text is in [LICENSE-APACHE](LICENSE-APACHE)
regardless.

Upstream binaryen.js (`npm:binaryen`, Apache-2.0), used by `comparison/`, is installed from npm on
demand and is not committed, so it is not listed here.

## Emscripten

Emscripten is available under the MIT license and the University of Illinois/NCSA Open Source
License; MIT is relied on here. Text from Emscripten 6.0.13's `LICENSE`:

```text
Copyright (c) 2010-2014 Emscripten authors, see AUTHORS file.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## musl libc (in Emscripten's and wasi-libc's C library)

From musl's `COPYRIGHT`, as shipped in Emscripten 6.0.13 (`system/lib/libc/musl/COPYRIGHT`):

```text
Copyright © 2005-2020 Rich Felker, et al.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## dlmalloc (Emscripten's default allocator)

Written by Doug Lea and released to the public domain
(<http://creativecommons.org/publicdomain/zero/1.0/>). No notice is required; it is listed for
completeness.

## wasi-libc (in the `wasm32-wasip1` Rust fixtures)

Offered under Apache-2.0 WITH LLVM-exception, Apache-2.0, or MIT; its musl-derived parts are under
musl's MIT license above. MIT is relied on here, with the MIT terms as reproduced under
"Rust standard library" below and the holders "the wasi-libc contributors"
(<https://github.com/WebAssembly/wasi-libc>).

## Rust standard library

The Rust Standard Library is licensed under the Apache License 2.0 or the MIT license, at the
licensee's option; MIT is relied on here. Copyright: The Rust Project Developers
(<https://thanks.rust-lang.org>). Its out-of-tree dependencies and their notices are listed in the
`COPYRIGHT-library.html` that ships with each Rust toolchain (`share/doc/rust/`).

```text
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Zig standard library and compiler-rt

From Zig's `LICENSE`:

```text
The MIT License (Expat)

Copyright (c) Zig contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## TinyGo

From TinyGo v0.45.0's `LICENSE` (BSD-3-Clause; its redistribution clause asks for this notice to
accompany binary forms):

```text
Copyright (c) 2018-2026 The TinyGo Authors. All rights reserved.

TinyGo includes portions of the Go standard library.
Copyright 2009 The Go Authors. All rights reserved.
See https://github.com/golang/go/blob/master/LICENSE for license information.

TinyGo includes portions of LLVM, which is under the Apache License v2.0 with
LLVM Exceptions. See https://llvm.org/LICENSE.txt for license information.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of the copyright holder nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Go standard library (in the TinyGo modules)

From Go's `LICENSE` (BSD-3-Clause):

```text
Copyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
