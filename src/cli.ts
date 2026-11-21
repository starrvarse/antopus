#!/usr/bin/env node
// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * `npx antopus <command>`: studio (the default), mcp, upgrade, encrypt, decrypt, check, backup,
 * restore, compact, verify, about. Each command has --help.
 *
 * Exit codes: 0 done; 1 failed (the reason is printed, without a stack trace for the usual
 * cases: wrong or missing key, missing file, bad option); 2 the command worked and found a
 * problem (check: the database has problems; verify: the build is not signed).
 *
 * The Studio and the MCP server are loaded only by their commands (dynamic import), so the
 * other commands start fast and load little.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, EncryptionError, FormatError, adoptDefaultDatabase, defaultDatabasePath, inspectFile, SIGNATURE, VERSION, FORMAT_VERSION } from './index.js';
import { SIGNATURE_FILE, verifyRelease } from './release/signature.js';

/** A mistake in how the command was called: printed as is, exit 1 */
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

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

interface Parsed {
  _: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

/** Options of one command: flags without a value and options with one; anything else is refused */
function parseArgs(args: string[], command: string, flags: string[], valued: string[]): Parsed {
  const out: Parsed = { _: [], flags: new Set(), values: new Map() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h') {
      out.flags.add('--help');
      continue;
    }
    if (a.startsWith('-') && a !== '-') {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      const alias = name === '-p' ? '--port' : name;
      if (valued.includes(alias)) {
        const value = eq > 0 ? a.slice(eq + 1) : args[++i];
        if (value === undefined || value === '') throw new UsageError(`${alias} needs a value (see: npx antopus ${command} --help)`);
        out.values.set(alias, value);
      } else if (flags.includes(alias) || alias === '--help') {
        if (eq > 0) throw new UsageError(`${alias} takes no value`);
        out.flags.add(alias);
      } else {
        throw new UsageError(`Unknown option ${name} for "${command}" (see: npx antopus ${command} --help)`);
      }
    } else out._.push(a);
  }
  return out;
}

function positionals(p: Parsed, command: string, min: number, max: number, usage: string): string[] {
  if (p._.length < min || p._.length > max) throw new UsageError(`Usage: npx antopus ${command} ${usage}`);
  return p._;
}

/** A database file that must exist */
function existingFile(file: string): string {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new UsageError(`Database file "${resolved}" does not exist`);
  if (!fs.statSync(resolved).isFile()) throw new UsageError(`"${resolved}" is not a file`);
  return resolved;
}

const mb = (n: number) => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' bytes');

const MAIN_HELP = `Antopus v${VERSION}
${SIGNATURE}

Usage: npx antopus <command> [options]

Commands:
  studio [file]                 open the Studio web console (the default command)
  mcp <file>                    serve the database to AI tools over MCP (npx antopus mcp --help)
  check <file>                  read the whole database and report problems
  backup <file> <target>        copy the database while it may be in use
  restore <backup> <target>     put a backup in place of a database file
  upgrade <file>                bring a file made by 0.2.x to the current format
  encrypt <file>                encrypt a database file in place
  decrypt <file>                remove the encryption of a database file
  compact <file>                shrink the file to the size of its data
  verify                        check this installed package against its release signature
  about [file]                  name, version, signature and format (of a file too)

Options for every command:
  --key <key>      key or passphrase of an encrypted database. Safer: the ANTOPUS_KEY
                   environment variable (a command line is visible to other users)
  --help, -h       help for a command, e.g. npx antopus check --help
  --version, -v    the version

The default file is ${defaultDatabasePath()} (set ANTOPUS_HOME to change the folder).
.arifdb is the recommended extension; any file name works.
Exit codes: 0 done, 1 failed, 2 found a problem (check, verify).
`;

const HELP: Record<string, string> = {
  studio: `Usage: npx antopus studio [file] [--port <n>] [--host <h>] [--key <key>]

Open the Studio web console for a database (the default file when none is given).
An encrypted file opened without a key starts locked: the page asks for the key.

Options:
  --port, -p <n>   port (default 5555)
  --host <h>       address to listen on (default localhost). Studio has no login: keep it on
                   this machine. Keys typed into the page are only accepted from this machine.
  --key <key>      key or passphrase (or ANTOPUS_KEY)

Examples:
  npx antopus
  npx antopus studio ./shop.arifdb --port 8080
  ANTOPUS_KEY=... npx antopus studio ./vault.arifdb
`,
  check: `Usage: npx antopus check <file> [--key <key>] [--json]

Read the whole database without changing it: header and identity stamp, every page (and its
authentication tag when encrypted), every B-tree, the free list, and index entries against rows.
Exit code 0 when it is healthy, 2 when problems were found.

  --json   print the full result as JSON
`,
  backup: `Usage: npx antopus backup <file> <target> [--key <key>]

Copy a database to <target> while apps may keep writing to it (a consistent snapshot).
An encrypted database gives an encrypted backup that the same key opens. With an automatic key
the key file is NOT copied into the backup: keep a copy of it apart.
`,
  restore: `Usage: npx antopus restore <backup> <target> [--key-file <file>] [--force]

Put a backup in place of a database file. The target must not be open anywhere.
  --force            replace a target that exists
  --key-file <file>  for a backup with an automatic key, a copy of its key file
`,
  upgrade: `Usage: npx antopus upgrade <file>

Bring a database file made by Antopus 0.2.x (format 1) to format ${FORMAT_VERSION}. A copy of the old
file is kept as <file>.v1.bak. Opening the file does the same; this command does it now.
`,
  encrypt: `Usage: npx antopus encrypt <file> (--key <key> | --auto-key)

Encrypt a database file in place (AES-256-GCM, every page and the log). The key is 32 bytes (64
hex characters or base64) or a passphrase. --auto-key makes a random key and keeps it in a key
file in your data folder instead (protects a copied file, not a taken-over machine).
Close the database everywhere first. The old unencrypted bytes are deleted, not wiped.
`,
  decrypt: `Usage: npx antopus decrypt <file> [--key <key>]

Remove the encryption of a database file (rewritten as a plain file). Needs the key, unless it
is in an automatic key file. Close the database everywhere first.
`,
  compact: `Usage: npx antopus compact <file> [--key <key>]

Rewrite the file so it takes only the space its data needs. Close it everywhere first.
`,
  verify: `Usage: npx antopus verify [--dist <folder>] [--json]

Check the files of this installed package against ${SIGNATURE_FILE}, the list of file hashes
signed with the Antopus release key. Exit code 0 when every file matches, 1 when something was
changed, 2 when the build is not signed (a development build).
  --dist <folder>   check another package folder
`,
  about: `Usage: npx antopus about [file] [--json]

Name, version, signature and the file format this build writes. With a file: its format and
whether it is encrypted (read from its header; the file is not opened or changed).
`,
};

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const key = takeKey(args);

  if (args[0] === '--version' || args[0] === '-v') {
    console.log(VERSION);
    return 0;
  }
  if (args[0] === 'mcp') {
    // Loaded only for this command; stdout is kept for the protocol
    const { runMcpCli } = await import('./ai/mcp-cli.js');
    await runMcpCli(args.slice(1), key);
    return -1;
  }
  if (args[0] === 'help' || ((args[0] === '--help' || args[0] === '-h') && args.length === 1)) {
    const topic = args[1];
    console.log(topic && HELP[topic] ? HELP[topic] : MAIN_HELP);
    return 0;
  }

  const command = args[0] && !args[0].startsWith('-') && HELP[args[0]] !== undefined ? args[0] : 'studio';
  const rest = command === args[0] ? args.slice(1) : args;
  const keyOpts = key !== undefined ? { encryptionKey: key } : {};

  switch (command) {
    case 'check': {
      const p = parseArgs(rest, command, ['--json'], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 1, 1, '<file>');
      const target = existingFile(file);
      const result = await Antopus.check(target, keyOpts);
      if (p.flags.has('--json')) console.log(JSON.stringify({ file: target, ...result }, null, 2));
      else {
        const s = result.stats;
        console.log(`${target}`);
        console.log(`  ${s.pages} pages (${s.usedPages} used, ${s.freePages} free, ${s.unusedPages} unused), ${s.tables} tables, ${s.indexes} indexes, ${s.rows} rows${s.encrypted ? ', encrypted' : ''}`);
        if (result.ok) console.log('  OK: no problems found');
        else {
          console.log(`  ${result.problems.length} problem(s):`);
          for (const pr of result.problems) console.log(`  - [${pr.kind}] ${pr.message}`);
        }
      }
      return result.ok ? 0 : 2;
    }

    case 'backup': {
      const p = parseArgs(rest, command, [], []);
      if (p.flags.has('--help')) return help(command);
      const [file, target] = positionals(p, command, 2, 2, '<file> <target>');
      const db = new Antopus({ path: existingFile(file), sweepInterval: 0, ...keyOpts });
      try {
        await db.initPromise;
        const r = await db.backup(target);
        console.log(`Backup written: ${r.file} (${mb(r.bytes)}${r.encrypted ? ', encrypted: the same key opens it' : ''})`);
        if (r.keyFile) console.log(`The database uses an automatic key. The backup needs that key file, which is NOT in it:\n  ${r.keyFile}\nKeep a copy of it apart from the backup (restore takes it with --key-file).`);
      } finally {
        await db.close();
      }
      return 0;
    }

    case 'restore': {
      const p = parseArgs(rest, command, ['--force'], ['--key-file']);
      if (p.flags.has('--help')) return help(command);
      const [backup, target] = positionals(p, command, 2, 2, '<backup> <target>');
      const from = existingFile(backup);
      const to = path.resolve(target);
      if (fs.existsSync(to) && !p.flags.has('--force')) throw new UsageError(`"${to}" exists; add --force to replace it`);
      const keyFile = p.values.get('--key-file');
      const r = await Antopus.restore(from, to, keyFile !== undefined ? { keyFile: path.resolve(keyFile) } : {});
      console.log(`Restored ${from} to ${r.file} (${mb(r.bytes)}${r.encrypted ? ', encrypted' : ''})`);
      return 0;
    }

    case 'upgrade': {
      const p = parseArgs(rest, command, [], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 1, 1, '<file>');
      const target = existingFile(file);
      const info = inspectFile(target);
      if (info.state === 'other') throw new FormatError(`"${target}" is not an Antopus database`);
      if (info.state === 'blank') throw new UsageError(`"${target}" is empty: there is nothing to upgrade`);
      if (info.state === 'v2') {
        console.log(`${target} is already format ${FORMAT_VERSION}${info.encrypted ? ' (encrypted)' : ''}: nothing to do`);
        return 0;
      }
      const db = new Antopus({ path: target, sweepInterval: 0 });
      try {
        await db.initPromise;
      } finally {
        await db.close();
      }
      console.log(`Upgraded ${target} from format 1 to format ${FORMAT_VERSION}`);
      if (fs.existsSync(`${target}.v1.bak`)) console.log(`The original is kept as ${target}.v1.bak (delete it when you no longer need it)`);
      return 0;
    }

    case 'encrypt': {
      const p = parseArgs(rest, command, ['--auto-key'], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 1, 1, '<file> (--key <key> | --auto-key)');
      const target = existingFile(file);
      if (key !== undefined && p.flags.has('--auto-key')) throw new UsageError('Give either --key (or ANTOPUS_KEY) or --auto-key, not both');
      if (key === undefined && !p.flags.has('--auto-key')) {
        throw new UsageError('encrypt needs the new key: --key <key> or the ANTOPUS_KEY environment variable (or --auto-key to keep a random key in a key file)');
      }
      const { before, after } = await Antopus.encrypt(target, key);
      console.log(`Encrypted ${target} (${mb(before)} -> ${mb(after)})`);
      if (key === undefined) console.log('The key is in a key file in your data folder. Back it up: without it the database cannot be opened.');
      console.log('The old unencrypted bytes were deleted, not wiped; copies made earlier (backups, .v1.bak) are not touched.');
      return 0;
    }

    case 'decrypt': {
      const p = parseArgs(rest, command, [], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 1, 1, '<file>');
      const target = existingFile(file);
      if (!inspectFile(target).encrypted) throw new EncryptionError('NOT_ENCRYPTED', `"${target}" is not encrypted`);
      const { before, after } = await Antopus.decrypt(target, key);
      console.log(`Decrypted ${target} (${mb(before)} -> ${mb(after)}); it is now a plain file`);
      return 0;
    }

    case 'compact': {
      const p = parseArgs(rest, command, [], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 0, 1, '[file]');
      const target = file === undefined ? path.resolve(adoptDefaultDatabase()) : existingFile(file);
      console.log(`Compacting ${target} (make sure nothing else has it open)...`);
      const { before, after } = await Antopus.compact(target, keyOpts);
      console.log(`Done: ${mb(before)} -> ${mb(after)}`);
      return 0;
    }

    case 'verify': {
      const p = parseArgs(rest, command, ['--json'], ['--dist']);
      if (p.flags.has('--help')) return help(command);
      positionals(p, command, 0, 0, '[--dist <folder>]');
      const dir = p.values.get('--dist') ?? packageFolder();
      const r = verifyRelease(dir);
      if (p.flags.has('--json')) console.log(JSON.stringify(r, null, 2));
      else if (r.status === 'unsigned') {
        console.log(`unsigned: This build is not signed: there is no ${SIGNATURE_FILE} in ${r.dir}.`);
        console.log('A development build or one you made yourself is not signed; the releases on npm are.');
      } else if (r.status === 'valid') {
        console.log(`valid: the ${r.files} files of @bigsur/antopus ${r.packageVersion} match the release signature (key ${r.keyId}).`);
      } else {
        console.log(`invalid: NOT verified: ${r.dir}`);
        for (const pr of r.problems.slice(0, 50)) console.log(`  - ${pr}`);
        if (r.problems.length > 50) console.log(`  ... and ${r.problems.length - 50} more`);
      }
      return r.status === 'valid' ? 0 : r.status === 'unsigned' ? 2 : 1;
    }

    case 'about': {
      const p = parseArgs(rest, command, ['--json'], []);
      if (p.flags.has('--help')) return help(command);
      const [file] = positionals(p, command, 0, 1, '[file]');
      const about: Record<string, unknown> = { name: 'Antopus', version: VERSION, signature: SIGNATURE, formatVersion: FORMAT_VERSION, node: process.version, package: packageFolder() };
      if (file !== undefined) {
        const target = existingFile(file);
        const info = inspectFile(target);
        about.file = {
          path: target,
          bytes: fs.statSync(target).size,
          format: info.state === 'v2' ? FORMAT_VERSION : info.state === 'v1' ? 1 : null,
          state: info.state === 'other' ? 'not an Antopus database' : info.state === 'blank' ? 'empty' : info.state === 'v1' ? 'format 1 (npx antopus upgrade)' : `format ${FORMAT_VERSION}`,
          encrypted: info.encrypted,
        };
      }
      if (p.flags.has('--json')) console.log(JSON.stringify(about, null, 2));
      else {
        console.log(`Antopus ${VERSION} (writes file format ${FORMAT_VERSION}, Node ${process.version})`);
        console.log(SIGNATURE);
        const f = about.file as Record<string, unknown> | undefined;
        if (f) console.log(`${f.path}: ${f.state}${f.encrypted ? ', encrypted' : ''}, ${mb(f.bytes as number)}`);
      }
      return 0;
    }

    default:
      return studio(rest, key);
  }
}

function help(command: string): number {
  console.log(HELP[command]);
  return 0;
}

/** The folder of this package's built files (where SIGNATURE.json sits) */
function packageFolder(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

async function studio(args: string[], key: string | undefined): Promise<number> {
  const p = parseArgs(args, 'studio', [], ['--port', '--host']);
  if (p.flags.has('--help')) return help('studio');
  const [file] = positionals(p, 'studio', 0, 1, '[file] [--port <n>] [--host <h>]');
  const port = p.values.has('--port') ? Number(p.values.get('--port')) : 5555;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port must be a port number (0-65535), got ${p.values.get('--port')}`);
  const host = p.values.get('--host') ?? 'localhost';
  // No path given: the default file (default.db from before 0.3.0 is renamed to default.arifdb)
  const resolvedPath = path.resolve(file ?? adoptDefaultDatabase());

  // The Studio is loaded only for this command
  const { startStudio } = await import('./studio/index.js');
  // A database that does not open (wrong key, not a database) ends the command with the reason
  // instead of leaving a console that cannot show anything. An encrypted file without a key
  // opens locked: the page asks for the key.
  const running = await startStudio({ path: resolvedPath, port, host, ...(key !== undefined ? { encryptionKey: key } : {}) });
  console.log(`
  Antopus Studio
  Database file:  ${resolvedPath}
  Local URL:      ${running.url}
  ${SIGNATURE}
`);
  if (running.locked) {
    console.error(`Antopus: "${resolvedPath}" is encrypted and no key was given [KEY_REQUIRED]. Enter the key on the Studio page (accepted from this machine only), or start with --key / ANTOPUS_KEY.`);
  }
  console.log(`⚡ Antopus Studio is running at: ${running.url}`);
  const stop = async () => {
    console.log('\nClosing Antopus Studio...');
    await running.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return -1;
}

main().then(
  code => {
    // -1: a server keeps running (studio, mcp)
    if (code >= 0) process.exitCode = code;
  },
  err => {
    // The usual failures say it all; no stack trace
    if (err instanceof EncryptionError) console.error(`Antopus: ${err.message} [${err.code}]`);
    else if (err instanceof UsageError || err instanceof FormatError || err?.name === 'AiError' || err?.name === 'OrmError') console.error(`Antopus: ${err.message}`);
    else if (err?.code === 'EADDRINUSE') console.error(`Antopus: the port is in use (${err.message}); choose another with --port`);
    else if (err instanceof Error && /^(Database file|Antopus\.restore|backup\(file\)|The database|"[^"]*" is )/.test(err.message)) console.error(`Antopus: ${err.message}`);
    else console.error('Antopus failed:', err);
    process.exit(1);
  }
);
