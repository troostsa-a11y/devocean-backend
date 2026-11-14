---
name: Shared middleware runtimes
description: Import constraints for website modules used by native Node and Cloudflare's bundler.
---

Shared website middleware must work both as a native Node ES module in the
preview server and as a Cloudflare bundle. Keep JSON that is imported as a
module under the source tree and use JSON import attributes in native-Node
imports; reserve the public directory for assets requested by URL.

**Why:** The website preview imports the middleware directly. Bundlers can
successfully rewrite imports that native Node rejects, while importing from
Vite's public directory can produce development warnings despite a successful
production build.

**How to apply:** After adding shared imports, check that the middleware imports
under the project's Node runtime as well as compiling for Cloudflare. Do not
interpret a preview port timeout as a forwarding problem until startup errors
have been inspected.
