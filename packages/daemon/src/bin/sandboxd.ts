#!/usr/bin/env node
/** `sandboxd` process entrypoint. SPEC.md §5. */
import { runDaemon } from "../main.js";

const daemon = await runDaemon(process.argv.slice(2));
process.stdout.write(`${JSON.stringify({ listening: daemon.rpc?.address ?? null })}\n`);
