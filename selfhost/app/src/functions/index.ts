import type { FastifyInstance } from 'fastify';
// TODO(functions): được subagent triển khai.
export async function functionsPlugin(app: FastifyInstance) {
  app.all('/functions/v1/*', async (_req, reply) => reply.code(501).send({ error: 'not_implemented' }));
}
