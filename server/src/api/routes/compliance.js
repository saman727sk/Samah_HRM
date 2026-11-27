import * as c from '../../services/compliance.js';

// A 10 MB scan is about 13.4 MB as base64 JSON.
const UPLOAD_LIMIT = 15 * 1024 * 1024;

/** /api/compliance: documents with expiry dates, policy acceptance, statutory deadlines and trainings. */
export default async function complianceRoutes(app) {
  app.get('/summary', async (req) => c.summary(req.ctx, req.query));
  app.get('/people', async (req) => c.listPeople(req.ctx, req.query));

  app.get('/documents', async (req) => c.listDocuments(req.ctx, req.query));
  app.post('/documents', async (req, reply) => reply.status(201).send(await c.createDocument(req.ctx, req.body ?? {})));
  app.post('/documents/request', async (req, reply) => reply.status(201).send(await c.requestDocument(req.ctx, req.body ?? {})));
  app.post('/documents/submit', { bodyLimit: UPLOAD_LIMIT }, async (req, reply) =>
    reply.status(201).send(await c.submitDocument(req.ctx, req.body ?? {})));
  app.post('/documents/:id/review', async (req) => c.reviewDocument(req.ctx, req.params.id, req.body ?? {}));
  app.patch('/documents/:id', async (req) => c.updateDocument(req.ctx, req.params.id, req.body ?? {}));
  app.delete('/documents/:id', async (req, reply) => { await c.deleteDocument(req.ctx, req.params.id); return reply.status(204).send(); });
  app.post('/documents/:id/files', { bodyLimit: UPLOAD_LIMIT }, async (req, reply) =>
    reply.status(201).send(await c.addDocumentFile(req.ctx, req.params.id, req.body ?? {})));
  app.get('/files/:fileId', async (req, reply) => {
    const f = await c.getDocumentFile(req.ctx, req.params.fileId);
    const ascii = f.name.replace(/[^\x20-\x7e]/g, '_');
    return reply.header('content-type', f.mime).header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .header('cache-control', 'private, no-store').send(f.buffer);
  });
  app.delete('/files/:fileId', async (req, reply) => { await c.deleteDocumentFile(req.ctx, req.params.fileId); return reply.status(204).send(); });

  app.get('/policies', async (req) => c.listPolicies(req.ctx, req.query));
  app.post('/policies', async (req, reply) => reply.status(201).send(await c.createPolicy(req.ctx, req.body ?? {})));
  app.get('/policies/:id', async (req) => c.getPolicy(req.ctx, req.params.id, req.query));
  app.patch('/policies/:id', async (req) => c.updatePolicy(req.ctx, req.params.id, req.body ?? {}));
  app.post('/policies/:id/status', async (req) => c.setPolicyStatus(req.ctx, req.params.id, req.body ?? {}));
  app.post('/policies/:id/accept', async (req) => c.acknowledgePolicy(req.ctx, req.params.id));
  app.delete('/policies/:id', async (req, reply) => { await c.deletePolicy(req.ctx, req.params.id); return reply.status(204).send(); });

  app.get('/obligations', async (req) => c.listObligations(req.ctx, req.query));
  app.post('/obligations', async (req, reply) => reply.status(201).send(await c.createObligation(req.ctx, req.body ?? {})));
  app.patch('/obligations/:id', async (req) => c.updateObligation(req.ctx, req.params.id, req.body ?? {}));
  app.post('/obligations/:id/complete', async (req) => c.completeObligation(req.ctx, req.params.id, req.body ?? {}));
  app.post('/obligations/:id/reopen', async (req) => c.reopenObligation(req.ctx, req.params.id));
  app.delete('/obligations/:id', async (req, reply) => { await c.deleteObligation(req.ctx, req.params.id); return reply.status(204).send(); });

  app.get('/trainings', async (req) => c.trainingMatrix(req.ctx, req.query));
  app.post('/trainings', async (req, reply) => reply.status(201).send(await c.createTraining(req.ctx, req.body ?? {})));
  app.patch('/trainings/:id', async (req) => c.updateTraining(req.ctx, req.params.id, req.body ?? {}));
  app.delete('/trainings/:id', async (req, reply) => { await c.deleteTraining(req.ctx, req.params.id); return reply.status(204).send(); });
  app.post('/trainings/:id/records', async (req, reply) => reply.status(201).send(await c.recordTraining(req.ctx, req.params.id, req.body ?? {})));
  app.get('/trainings/:id/records/:employeeId', async (req) => c.trainingHistory(req.ctx, req.params.id, req.params.employeeId));
  app.delete('/training-records/:id', async (req, reply) => { await c.deleteTrainingRecord(req.ctx, req.params.id); return reply.status(204).send(); });
}
