// Admin commands for the server shell. Usage:
//   node src/cli.ts <op> '<json input>'      e.g. node src/cli.ts create_api_key '{"name":"acme-app","project":"acme"}'
//   node src/cli.ts ops                      lists operations
import { openDb } from './db.ts';
import { ops, runOp } from './ops.ts';

const [op, input] = process.argv.slice(2);
openDb();
if (!op || op === 'ops') {
  for (const o of ops) console.log(`${o.name.padEnd(20)} ${o.description}`);
} else {
  const result = await runOp({ name: 'cli', projectId: null, canSend: true, person: true }, op, input ? JSON.parse(input) : {});
  console.log(JSON.stringify(result, null, 2));
}
