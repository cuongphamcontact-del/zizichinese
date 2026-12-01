import type { FastifyInstance } from 'fastify';
// TODO(storage): được subagent triển khai.
export async function storagePlugin(app: FastifyInstance) {
  app.all('/storage/v1/*', async (_req, reply) => reply.code(501).send({ error: 'not_implemented' }));
}
