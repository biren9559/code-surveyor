// Stands in for the Claude Code program: answers with the events the real one sends.
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(); }
const prompt = readFileSync(0, 'utf8');
const read = (id, file, bad) => {
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } });
  send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: bad }] } });
};
if (prompt === 'hang') setInterval(() => {}, 1000);
else if (prompt === 'limit') {
  send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1798542000 } });
  send({ type: 'result', subtype: 'success', is_error: true, result: 'nope', total_cost_usd: 0.1 });
} else if (prompt === 'budget') send({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.5 });
else if (prompt === 'login') send({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
else if (prompt === 'crash') { console.error('boom'); process.exit(3); }
else {
  read('1', `${process.cwd()}/src/a.js`, false);
  read('2', `${process.cwd()}/secret`, true);
  process.stdout.write('not json\n');
  send({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.25,
    structured_output: { args, token: process.env.GITHUB_TOKEN ?? null, cwd: process.cwd(), prompt } });
}
