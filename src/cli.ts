#!/usr/bin/env node

import { Antopus, EncryptionError, adoptDefaultDatabase, defaultDatabasePath, SIGNATURE, VERSION } from './index.js';
import * as path from 'node:path';

/**
 * The key for an encrypted database: --key <key>, or the ANTOPUS_KEY environment variable
 * (better: a command line can be seen by other users of the machine, the environment cannot).
 * The --key option and its value are taken out of args.
 */
function takeKey(args: string[]): string | undefined {
  let key: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--key') {
      key = args[i + 1];
      if (key === undefined) throw new EncryptionError('BAD_KEY', '--key needs a value (the key or passphrase of the database)');
      args.splice(i, 2);
      i--;
    } else if (args[i].startsWith('--key=')) {
      key = args[i].slice('--key='.length);
      args.splice(i, 1);
      i--;
    }
  }
  return key ?? (process.env.ANTOPUS_KEY ? process.env.ANTOPUS_KEY : undefined);
}

async function main() {
  const args = process.argv.slice(2);
  const key = takeKey(args);

  if (args[0] === 'mcp') {
    // Loaded only for this command; stdout is kept for the protocol
    const { runMcpCli } = await import('./ai/mcp-cli.js');
    await runMcpCli(args.slice(1), key);
    return;
  }

  if (args[0] === 'compact') {
    const file = path.resolve(args[1] ?? adoptDefaultDatabase());
    console.log(`Compacting ${file} (make sure nothing else has it open)...`);
    const mb = (n: number) => (n / 1024 / 1024).toFixed(1) + ' MB';
    const { before, after } = await Antopus.compact(file, key !== undefined ? { encryptionKey: key } : {});
    console.log(`Done: ${mb(before)} -> ${mb(after)}`);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
⚡ Antopus Studio CLI  v${VERSION}
${SIGNATURE}

Usage:
  npx antopus [dbPath] [options]
  npx antopus studio [dbPath] [options]
  npx antopus compact [dbPath]        shrink the file to the size of its data (close it first)
  npx antopus mcp <dbPath> [--write]  serve the database to AI tools over MCP (see: npx antopus mcp --help)
  npx antopus mcp --install [dbPath]  register it with Claude Code, Cursor, VS Code and Claude Desktop
  npx antopus studio <dbPath> --key <key>   open an encrypted database

  dbPath defaults to ${defaultDatabasePath()}
  (set ANTOPUS_HOME to change the folder)
  .arifdb is the recommended extension; any file name works, and files made by
  0.2.x (.db) are upgraded on open, keeping a copy as <file>.v1.bak

Options:
  --port, -p <number>   Port to run Studio on (default: 5555)
  --host <string>       Host address (default: localhost)
  --key <key>           Key or passphrase of an encrypted database. Safer: set the
                        ANTOPUS_KEY environment variable instead (a command line is
                        visible to other users of this machine)
  --help, -h            Show this help message

Examples:
  npx antopus
  npx antopus ./mydata.arifdb
  npx antopus studio ./mydata.arifdb --port 8080
`);
    process.exit(0);
  }

  // Parse db path
  let dbPath: string | null = null;
  let port = 5555;
  let host = 'localhost';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === 'studio') {
      continue;
    } else if (arg === '--port' || arg === '-p') {
      port = parseInt(args[++i], 10);
    } else if (arg === '--host') {
      host = args[++i];
    } else if (!arg.startsWith('-')) {
      dbPath = arg;
    }
  }

  // No path given: the default file (default.db from before 0.3.0 is renamed to default.arifdb)
  const resolvedPath = path.resolve(dbPath ?? adoptDefaultDatabase());

  console.log(`
┌────────────────────────────────────────────────────────┐
│  ⚡ Antopus Studio                                       │
│  📁 Database File: ${resolvedPath.padEnd(35)} │
│  🌐 Local URL:     http://${host}:${port}`.padEnd(57) + `│
│  🛡️  Zero-Dependency Pure TypeScript Engine             │
└────────────────────────────────────────────────────────┘
  ${SIGNATURE}
`);

  const db = new Antopus({
    path: resolvedPath,
    studio: { port, host },
    ...(key !== undefined ? { encryptionKey: key } : {}),
  });
  // A database that does not open (encrypted and no key, wrong key, not a database) ends the
  // command with the reason instead of leaving a console that cannot show anything
  await db.initPromise;

  // Keep process alive until Ctrl+C
  process.on('SIGINT', async () => {
    console.log('\nClosing Antopus Studio...');
    await db.close();
    process.exit(0);
  });
}

main().catch(err => {
  // For encryption problems the message says it all (and what to do); no stack trace
  if (err instanceof EncryptionError) console.error(`Antopus: ${err.message} [${err.code}]`);
  else if (err?.name === 'AiError') console.error(`Antopus: ${err.message}`);
  else console.error('Failed to start Antopus Studio:', err);
  process.exit(1);
});
