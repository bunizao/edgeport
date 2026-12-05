#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Agent } from './agent';
import { prepareSockets } from './socket';

const usage = `Usage: edgeport <origin> --edge <url> [--host-header <host>]

Expose a local dev server at your own Cloudflare hostname over one outbound
WebSocket. Works behind HTTPS proxies and in cloud dev containers.

Arguments:
  <origin>              Local server to expose, e.g. http://127.0.0.1:4321
                        (a bare port such as 4321 means http://127.0.0.1:4321)

Options:
  --edge <url>          Public URL of your deployed edgeport Worker
                        (env EDGEPORT_EDGE)
  --host-header <host>  Host header sent to the origin (default: the edge host)
  -h, --help            Show this help

Environment:
  EDGEPORT_SECRET       Shared secret, the same value as the Worker's
                        EDGEPORT_SECRET (required)
  HTTPS_PROXY, NO_PROXY Used for the connection to the edge
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    edge: { type: 'string' },
    'host-header': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}

const fail = (message: string): never => {
  process.stderr.write(`edgeport: ${message}\n\n${usage}`);
  process.exit(2);
};

const rawOrigin = positionals[0] ?? fail('missing <origin>');
const origin = /^\d+$/.test(rawOrigin) ? `http://127.0.0.1:${rawOrigin}` : rawOrigin;
const edge = values.edge ?? process.env.EDGEPORT_EDGE ?? fail('missing --edge');
const secret = process.env.EDGEPORT_SECRET ?? fail('EDGEPORT_SECRET is not set');

await prepareSockets();
const agent = new Agent({ edge, secret, origin, hostHeader: values['host-header'] });
agent.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    agent.stop();
    process.exit(0);
  });
}
