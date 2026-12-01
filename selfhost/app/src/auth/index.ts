import type { FastifyInstance } from 'fastify';
// TODO(auth): được subagent triển khai.
export async function authPlugin(app: FastifyInstance) {
  app.all('/auth/v1/*', async (_req, reply) => reply.code(501).send({ error: 'not_implemented' }));
}
