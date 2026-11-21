// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Antopus, antopus, type ChangeEvent } from '../index.js';

const child = fileURLToPath(new URL('../everyday.child.ts', import.meta.url));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function runChild(file: string, mode: string, arg = '', env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, mode, arg], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    proc.on('error', reject);
    proc.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`child ${mode} exited with ${code}: ${err}`))));
  });
}

/** Wait until fn() is true (polling), or fail after ms */
async function until(fn: () => boolean, ms = 5000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

describe('live queries: db.watch(table)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antopus-watch-'));
    file = path.join(dir, 'w.arifdb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('add, set (with old) and remove arrive after commit, in order', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const events: ChangeEvent[] = [];
    const off = db.watch('t', e => {
      events.push(e);
    });
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['a', 1]);
    await db.run('UPDATE t SET n = 2 WHERE id = 1');
    await db.run('DELETE FROM t WHERE id = 1');
    await until(() => events.length === 3);
    assert.deepStrictEqual(events.map(e => [e.type, e.table, e.row.n, e.old?.n]), [
      ['add', 't', 1, undefined],
      ['set', 't', 2, 1],
      ['remove', 't', 2, undefined],
    ]);
    off();
    await db.close();
  });

  test('nothing is delivered before the commit, nor for rolled-back work', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const events: ChangeEvent[] = [];
    db.watch('t', e => {
      events.push(e);
    });
    await db.transaction(async () => {
      await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['in tx', 1]);
      await sleep(30);
      assert.strictEqual(events.length, 0, 'not before the commit');
    });
    await until(() => events.length === 1);
    await assert.rejects(
      db.transaction(async () => {
        await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['rolled back', 2]);
        throw new Error('undo');
      })
    );
    // SQL BEGIN / ROLLBACK too
    await db.exec('BEGIN');
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['sql rollback', 3]);
    await db.exec('ROLLBACK');
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['after', 4]);
    await until(() => events.length === 2);
    await sleep(30);
    assert.deepStrictEqual(events.map(e => e.row.name), ['in tx', 'after']);
    await db.close();
  });

  test('a throwing or slow callback never blocks or breaks writers; errors go to onError', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const errors: unknown[] = [];
    let slowCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    db.watch('t', () => {
      throw new Error('callback failed');
    }, { onError: err => errors.push(err) });
    db.watch('t', async () => {
      slowCalls++;
      await gate; // never finishes until released
    });
    const started = Date.now();
    for (let i = 0; i < 20; i++) await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['w', i]);
    assert.ok(Date.now() - started < 3000, 'writers did not wait for the callbacks');
    assert.strictEqual((await db.query('SELECT COUNT(*) AS c FROM t')).rows[0].c, 20);
    await until(() => errors.length === 20, 5000, 'errors');
    assert.ok(errors.every(e => e instanceof Error && e.message === 'callback failed'));
    // The slow watcher got its first event and waits; later ones queue behind it (in order)
    assert.strictEqual(slowCalls, 1);
    release();
    await until(() => slowCalls === 20, 5000, 'slow watcher');
    await db.close();
  });

  test('without onError a failing callback becomes a process warning', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    try {
      db.watch('t', () => Promise.reject(new Error('async failure')));
      await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['x', 1]);
      await until(() => warnings.some(w => w.message.includes('async failure')));
    } finally {
      process.off('warning', onWarning);
      await db.close();
    }
  });

  test('unsubscribe stops events, and stops the poll timer when the last watcher leaves', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const a: ChangeEvent[] = [];
    const b: ChangeEvent[] = [];
    const offA = db.watch('t', e => {
      a.push(e);
    });
    const offB = db.watch('t', e => {
      b.push(e);
    });
    assert.deepStrictEqual(db.watchState, { watchers: 2, polling: true });
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['one', 1]);
    await until(() => a.length === 1 && b.length === 1);
    offA();
    offA(); // twice is harmless
    assert.deepStrictEqual(db.watchState, { watchers: 1, polling: true });
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['two', 2]);
    await until(() => b.length === 2);
    assert.strictEqual(a.length, 1);
    offB();
    assert.deepStrictEqual(db.watchState, { watchers: 0, polling: false });
    await db.close();
  });

  test('bad arguments are refused with clear errors', async () => {
    const db = new Antopus(':memory:');
    assert.throws(() => db.watch('', () => {}), /table name/);
    assert.throws(() => db.watch('t', null as any), /callback must be a function/);
    assert.throws(() => db.watch('t', () => {}, { pollMs: 1 }), /pollMs/);
    assert.throws(() => db.watch('t', () => {}, { pollMs: Infinity }), /pollMs/);
    assert.throws(() => db.watch('t', () => {}, { onError: 'x' as any }), /onError/);
    await db.close();
    assert.throws(() => db.watch('t', () => {}), /closed/);
  });

  test('watching under row-level security delivers only rows the context can see', async () => {
    const db = new Antopus(':memory:');
    await db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, title TEXT)');
    db.policy('docs', { for: ['SELECT'], using: (ctx: any, row: any) => ctx?.user === row.owner });
    const ann: ChangeEvent[] = [];
    const bob: ChangeEvent[] = [];
    db.as({ user: 'ann' }).watch('docs', e => {
      ann.push(e);
    });
    db.as({ user: 'bob' }).watch('docs', e => {
      bob.push(e);
    });
    await db.run('INSERT INTO docs (owner, title) VALUES (?, ?)', ['ann', 'a1']);
    await db.run('INSERT INTO docs (owner, title) VALUES (?, ?)', ['bob', 'b1']);
    // Given from ann to bob: ann sees it leave, bob sees it arrive; neither sees the other's row
    await db.run("UPDATE docs SET owner = 'bob' WHERE title = 'a1'");
    await until(() => ann.length === 2 && bob.length === 2);
    await sleep(20);
    assert.deepStrictEqual(ann.map(e => [e.type, e.row.title, e.row.owner, e.old]), [
      ['add', 'a1', 'ann', undefined],
      ['remove', 'a1', 'ann', undefined],
    ]);
    assert.deepStrictEqual(bob.map(e => [e.type, e.row.title, e.row.owner]), [
      ['add', 'b1', 'bob'],
      ['add', 'a1', 'bob'],
    ]);
    await db.close();
  });

  test('two processes: changes committed by another process arrive through the poll', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const events: ChangeEvent[] = [];
    const off = db.watch('t', e => {
      events.push(e);
    }, { pollMs: 20 });
    // Our own change, then the child's: 5 inserts, an update, a delete
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['parent', 100]);
    await runChild(file, 'write', '5');
    await until(() => events.length === 8, 10_000, 'events from the child');
    assert.deepStrictEqual(
      events.map(e => [e.type, e.row.name, e.old?.n ?? null]),
      [['add', 'parent', null], ...[0, 1, 2, 3, 4].map(i => ['add', `child ${i}`, null]), ['set', 'child 0', 0], ['remove', 'child 1', null]]
    );
    // The change records exist only because someone else watches: trimmed later, never needed otherwise
    off();
    assert.strictEqual(db.watchState.polling, false);
    await db.close();
  });

  test('two processes: a watcher in another process gets this process\'s commits, not rolled-back ones', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    // The child watches until it saw 3 events
    const proc = spawn(process.execPath, ['--import', 'tsx', child, file, 'watch', '3'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => (out += d));
    proc.stderr.on('data', d => (err += d));
    const exited = new Promise<number | null>(resolve => proc.on('exit', resolve));
    await until(() => out.includes('ready'), 15_000, `child ready (${err})`);
    await assert.rejects(
      db.transaction(async () => {
        await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['never', 0]);
        throw new Error('rolled back');
      })
    );
    await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['x', 1]);
    await db.run("UPDATE t SET n = 2 WHERE name = 'x'");
    await db.run("DELETE FROM t WHERE name = 'x'");
    assert.strictEqual(await exited, 0, err);
    const lines = out.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    assert.deepStrictEqual(lines, [
      { type: 'add', name: 'x', n: 1, old: null },
      { type: 'set', name: 'x', n: 2, old: 1 },
      { type: 'remove', name: 'x', n: 2, old: null },
    ]);
    await db.close();
  });

  test('a watcher started inside a transaction that rolls back still gets other processes\' changes', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    const events: ChangeEvent[] = [];
    await assert.rejects(
      db.transaction(async () => {
        db.watch('t', e => {
          events.push(e);
        }, { pollMs: 20 });
        throw new Error('undo');
      })
    );
    await runChild(file, 'write', '2');
    await until(() => events.length === 4, 10_000, 'events from the child');
    assert.deepStrictEqual(events.map(e => e.type), ['add', 'add', 'set', 'remove']);
    await db.close();
  });

  test('a table nobody else watches gets no change records', async () => {
    const db = new Antopus(file);
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
    db.watch('t', () => {});
    for (let i = 0; i < 10; i++) await db.run('INSERT INTO t (name, n) VALUES (?, ?)', ['local', i]);
    assert.strictEqual((await db.getTables()).includes('_antopus_changes'), false);
    await db.close();
  });
});

describe('live queries: db.<model>.watch(filter)', () => {
  test('filter, enter/leave semantics, shaped rows, soft delete', async () => {
    const db = antopus(':memory:', {
      Post: { title: 'string', views: 'int = 0', published: 'bool = false', $softDelete: true },
    });
    const events: ChangeEvent<any>[] = [];
    const off = db.post.watch({ published: true }, e => {
      events.push(e);
    });
    const p = await db.post.add({ title: 'draft' }); // not published: not in view
    await db.post.set(p.id, { published: true }); // comes into view
    await db.post.set(p.id, { views: 5 }); // changes in view
    await db.post.set(p.id, { published: false }); // leaves the view
    await db.post.set(p.id, { published: true });
    await db.post.remove(p.id); // soft delete: leaves the view
    await until(() => events.length === 5);
    assert.deepStrictEqual(events.map(e => [e.type, e.row.title, e.row.views, e.row.published, e.old?.views]), [
      ['add', 'draft', 0, true, undefined],
      ['set', 'draft', 5, true, 0],
      ['remove', 'draft', 5, true, undefined],
      ['add', 'draft', 5, true, undefined],
      ['remove', 'draft', 5, true, undefined],
    ]);
    // Rows come shaped like the model's records (booleans, not 0/1)
    assert.strictEqual(typeof events[0].row.published, 'boolean');
    off();
    await db.close();
  });

  test('watch(callback) without a filter, operators, and bad filters', async () => {
    const db = antopus(':memory:', { Item: { name: 'string', qty: 'int = 0' } });
    const all: ChangeEvent<any>[] = [];
    const big: ChangeEvent<any>[] = [];
    db.item.watch(e => {
      all.push(e);
    });
    db.item.watch({ qty: { gte: 10 } }, e => {
      big.push(e);
    });
    await db.item.add({ name: 'a', qty: 1 });
    await db.item.add({ name: 'b', qty: 20 });
    await until(() => all.length === 2 && big.length === 1);
    assert.strictEqual(big[0].row.name, 'b');
    assert.throws(() => db.item.watch({ nope: 1 } as any, () => {}), /Unknown field "nope"/);
    assert.throws(() => db.item.watch({ qty: 1 }, 'x' as any), /callback must be a function/);
    await db.close();
  });

  test('db.as(ctx).<model>.watch only delivers what the context can read; password fields never appear', async () => {
    const db = antopus(':memory:', { Note: { owner: 'string', text: 'string', secret: 'password?' } });
    await db.ready;
    db.$db.policy('Note', { for: ['SELECT'], using: (ctx: any, row: any) => ctx?.owner === row.owner });
    const ann: ChangeEvent<any>[] = [];
    db.as({ owner: 'ann' }).note.watch(e => {
      ann.push(e);
    });
    await db.note.add({ owner: 'bob', text: 'b' });
    await db.note.add({ owner: 'ann', text: 'a', secret: 'hunter2' });
    await until(() => ann.length === 1);
    await sleep(20);
    assert.strictEqual(ann.length, 1);
    assert.strictEqual(ann[0].row.text, 'a');
    assert.ok(!('secret' in ann[0].row));
    await db.close();
  });

  test('db.watch(modelName) on the simple client gives raw rows of the model table', async () => {
    const db = antopus(':memory:', { Tag: { label: 'string unique' } });
    const events: ChangeEvent[] = [];
    db.watch('Tag', e => {
      events.push(e);
    });
    await db.tag.add({ label: 'x' });
    await until(() => events.length === 1);
    assert.strictEqual(events[0].row.label, 'x');
    await db.close();
  });
});
