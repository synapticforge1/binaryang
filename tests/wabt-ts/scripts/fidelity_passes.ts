// Copyright (c) 2026 Jon Marcum
// Licensed under the MIT License. See LICENSE-MIT in the repository root.
//
// Prints the registered passes, for fidelity.test.ts.

import { listPasses } from '../../../src/passes/index.ts';

console.log(listPasses().join('\n'));
