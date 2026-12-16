#!/usr/bin/env node
// Runs the built CLI. Build first with `npm run build`; during development use `npm run fsa -- <command>`.
import { main } from '../dist/cli.js';

process.exitCode = await main(process.argv.slice(2));
