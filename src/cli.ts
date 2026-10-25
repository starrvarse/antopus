#!/usr/bin/env node

import { Antopus, defaultDatabasePath } from './index.js';
import * as path from 'node:path';

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'compact') {
    const file = path.resolve(args[1] ?? defaultDatabasePath());
    console.log(`Compacting ${file} (make sure nothing else has it open)...`);
    const mb = (n: number) => (n / 1024 / 1024).toFixed(1) + ' MB';
    const { before, after } = await Antopus.compact(file);
    console.log(`Done: ${mb(before)} -> ${mb(after)}`);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
⚡ Antopus Studio CLI
Usage:
  npx antopus [dbPath] [options]
  npx antopus studio [dbPath] [options]
  npx antopus compact [dbPath]        shrink the file to the size of its data (close it first)

  dbPath defaults to ${defaultDatabasePath()}
  (set ANTOPUS_HOME to change the folder)

Options:
  --port, -p <number>   Port to run Studio on (default: 5555)
  --host <string>       Host address (default: localhost)
  --help, -h            Show this help message

Examples:
  npx antopus
  npx antopus ./mydata.db
  npx antopus studio ./mydata.db --port 8080
`);
    process.exit(0);
  }

  // Parse db path
  let dbPath = defaultDatabasePath();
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

  const resolvedPath = path.resolve(dbPath);

  console.log(`
┌────────────────────────────────────────────────────────┐
│  ⚡ Antopus Studio                                       │
│  📁 Database File: ${resolvedPath.padEnd(35)} │
│  🌐 Local URL:     http://${host}:${port}`.padEnd(57) + `│
│  🛡️  Zero-Dependency Pure TypeScript Engine             │
└────────────────────────────────────────────────────────┘
`);

  const db = new Antopus({
    path: resolvedPath,
    studio: { port, host }
  });

  // Keep process alive until Ctrl+C
  process.on('SIGINT', async () => {
    console.log('\nClosing Antopus Studio...');
    await db.close();
    process.exit(0);
  });
}

main().catch(err => {
  console.error('Failed to start Antopus Studio:', err);
  process.exit(1);
});
