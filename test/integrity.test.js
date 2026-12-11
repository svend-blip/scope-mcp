import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ProjectState, SNAPSHOT_KEEP } from '../src/state.js';

// S-06 (2026-12-11): DSH shares one scope-mcp server between all sessions and sends no caller
// identity, so the server cannot check roles. What it can do: refuse writes when started
// read-only, journal every write, and snapshot state before a call that can discard it.
const SERVER = fileURLToPath(new URL('../src/server.js', import.meta.url));

async function connect(dbPath, env = {}) {
  const client = new Client({ name: 'scope-mcp-test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--no-warnings', SERVER, '--db', dbPath],
      env: { ...process.env, ...env }
    })
  );
  return client;
}

function dbInTmp() {
  return join(mkdtempSync(join(tmpdir(), 'scope-mcp-integrity-')), 'state.db');
}

test('a read-only server refuses every write and still answers reads', async () => {
  const dbPath = dbInTmp();
  const client = await connect(dbPath, { SCOPE_MCP_READ_ONLY: '1' });
  const refused = await client.callTool({ name: 'init_project', arguments: { objective: 'x', reset: true } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /init_project changes project state; this scope-mcp server is read-only/);
  const decision = await client.callTool({ name: 'record_decision', arguments: { text: 'y' } });
  assert.equal(decision.isError, true);
  const status = await client.callTool({ name: 'status', arguments: {} });
  assert.notEqual(status.isError, true);
  await client.close();
  const store = new ProjectState(dbPath);
  assert.equal(store.journalRows().length, 0, 'a refused call is not journaled');
  assert.equal(store.meta('objective'), null, 'nothing was written');
  store.close();
});

test('every write is journaled with its arguments; reads are not', async () => {
  const dbPath = dbInTmp();
  const client = await connect(dbPath);
  await client.callTool({ name: 'init_project', arguments: { objective: 'build it', workspace: undefined } });
  await client.callTool({ name: 'record_decision', arguments: { text: 'use sqlite' } });
  await client.callTool({ name: 'status', arguments: {} });
  await client.close();
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare('SELECT tool, args FROM journal ORDER BY seq').all();
  db.close();
  assert.deepEqual(rows.map((r) => r.tool), ['init_project', 'record_decision']);
  assert.deepEqual(JSON.parse(rows[1].args), { text: 'use sqlite' });
});

test('a reset is snapshotted first, and the snapshot holds what the reset wiped', async () => {
  const dbPath = dbInTmp();
  const client = await connect(dbPath);
  await client.callTool({ name: 'init_project', arguments: { objective: 'build it' } });
  await client.callTool({ name: 'record_decision', arguments: { text: 'keep me' } });
  await client.callTool({ name: 'init_project', arguments: { objective: 'build it', reset: true } });
  await client.close();
  const dir = join(dirname(dbPath), 'snapshots');
  const copies = readdirSync(dir).filter((name) => name.endsWith('-init_project.db'));
  assert.equal(copies.length, 1, 'only the reset call snapshots');
  const live = new ProjectState(dbPath);
  assert.equal(live.decisions().length, 0, 'the reset wiped the live decisions');
  live.close();
  const saved = new DatabaseSync(join(dir, copies[0]));
  assert.equal(saved.prepare('SELECT text FROM decisions').get().text, 'keep me');
  saved.close();
});

test('record_scope and set_goals snapshot through the server; a decision does not', async () => {
  const dbPath = dbInTmp();
  const client = await connect(dbPath);
  await client.callTool({ name: 'record_scope', arguments: { text: 'scope A' } });
  await client.callTool({ name: 'set_goals', arguments: { goals: [{ id: 'g1', title: 'one' }] } });
  await client.callTool({ name: 'record_decision', arguments: { text: 'no snapshot' } });
  await client.close();
  const names = readdirSync(join(dirname(dbPath), 'snapshots')).map((name) => name.replace(/^state-.*Z-/, ''));
  assert.deepEqual(names.sort(), ['record_scope.db', 'set_goals.db']);
});

test('snapshots are capped', () => {
  const dbPath = dbInTmp();
  const store = new ProjectState(dbPath);
  for (let i = 0; i < SNAPSHOT_KEEP + 3; i++) store.snapshot(`n${String(i).padStart(2, '0')}`);
  const dir = join(dirname(dbPath), 'snapshots');
  assert.equal(readdirSync(dir).length, SNAPSHOT_KEEP);
  store.close();
  assert.equal(new ProjectState(':memory:').snapshot('x'), null, 'an in-memory store has nothing to copy');
});
