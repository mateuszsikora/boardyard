// zod's settings for the browser (docs/features/web-ui-technical.md). zod compiles object parsers with
// `new Function` unless told not to, and decides so when a schema is built; the server's Content-Security-Policy
// forbids eval, and zod's probe for it would log a violation. main.tsx imports this module first, before any module
// that builds a schema (@boardyard/shared).

import { z } from "zod";

z.config({ jitless: true });
