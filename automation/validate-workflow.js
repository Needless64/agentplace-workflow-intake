'use strict';

/**
 * Structural checks on the generated n8n export.
 * Run: node automation/validate-workflow.js
 *
 * This does not replace importing the workflow into a live n8n instance — it
 * catches the breakages that make an export unimportable or silently wrong:
 * dangling connections, branches that never respond, empty Code nodes.
 */

const fs = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, '..', 'workflows', 'agentplace-request-intake.n8n.json');
const wf = JSON.parse(fs.readFileSync(file, 'utf8'));

let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.log('FAIL  ' + msg);
};
const ok = (msg) => console.log('PASS  ' + msg);

const names = new Set();
for (const node of wf.nodes) {
  if (!node.name) fail('node without a name');
  if (names.has(node.name)) fail('duplicate node name: ' + node.name);
  names.add(node.name);
  if (!node.type || !node.type.startsWith('n8n-nodes-base.')) fail('bad type on ' + node.name);
  if (!node.typeVersion) fail('missing typeVersion on ' + node.name);
  if (!Array.isArray(node.position) || node.position.length !== 2) fail('bad position on ' + node.name);
}
ok('every node has a name, type, typeVersion and position (' + wf.nodes.length + ' nodes)');

// Connection integrity + per-node branch counts.
for (const [source, outputs] of Object.entries(wf.connections)) {
  if (!names.has(source)) fail('connection from unknown node: ' + source);
  outputs.main.forEach((branch, i) => {
    for (const conn of branch) {
      if (!names.has(conn.node)) fail(source + ' -> unknown node ' + conn.node);
      if (conn.index !== 0) fail(source + ' -> ' + conn.node + ' uses non-main output');
    }
    void i;
  });
}
ok('all ' + Object.keys(wf.connections).length + ' connection sources and targets exist');

const byName = Object.fromEntries(wf.nodes.map((n) => [n.name, n]));
for (const node of wf.nodes) {
  const branches = (wf.connections[node.name]?.main || []).length;
  if (node.type === 'n8n-nodes-base.if' && branches !== 2) fail(node.name + ' (if) has ' + branches + ' branches');
  if (node.onError === 'continueErrorOutput' && branches !== 2) {
    fail(node.name + ' declares an error output but has ' + branches + ' branches');
  }
  if (node.type === 'n8n-nodes-base.code' && !(node.parameters?.jsCode || '').trim()) {
    fail(node.name + ' has an empty jsCode');
  }
}
ok('IF nodes and error-output nodes all declare the branches they need');

// Every terminal path must answer the HTTP caller (responseMode: responseNode).
const terminals = wf.nodes.filter((n) => !(wf.connections[n.name]?.main || []).some((b) => b.length));
const badTerminals = terminals.filter((n) => n.type !== 'n8n-nodes-base.respondToWebhook');
if (badTerminals.length) {
  badTerminals.forEach((n) => fail('path ends without responding: ' + n.name));
} else {
  ok('all ' + terminals.length + ' terminal paths end in a Respond to Webhook node');
}

// Reachability from the webhook.
const start = wf.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
const seen = new Set();
const walk = (name) => {
  if (seen.has(name)) return;
  seen.add(name);
  for (const branch of wf.connections[name]?.main || []) {
    for (const conn of branch) walk(conn.node);
  }
};
walk(start.name);
const orphans = wf.nodes.filter((n) => !seen.has(n.name)).map((n) => n.name);
if (orphans.length) fail('unreachable nodes: ' + orphans.join(', '));
else ok('every node is reachable from the Webhook');

// No credentials embedded in a file that is going to be emailed.
const withCreds = wf.nodes.filter((n) => n.credentials);
if (withCreds.length) fail('export embeds credentials on: ' + withCreds.map((n) => n.name).join(', '));
else ok('no credentials embedded in the export');

// Placeholders that must be filled in before it can run.
const placeholders = JSON.stringify(wf).match(/REPLACE_WITH_[A-Z_]+/g) || [];
ok('placeholders to fill in: ' + (placeholders.length ? [...new Set(placeholders)].join(', ') : 'none'));

void byName;
console.log('\n' + (failures === 0 ? 'workflow structure OK' : failures + ' problem(s) found'));
process.exit(failures === 0 ? 0 : 1);
