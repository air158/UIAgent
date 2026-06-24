import { Hono } from 'hono';
import type { ContextVariables } from '../types';
import * as openaiController from '../controllers/openai';

export function createOpenAIRoutes(): Hono<{ Variables: ContextVariables }> {
  const router = new Hono<{ Variables: ContextVariables }>();

  router.get('/v1/models', openaiController.listModels);
  router.post('/v1/chat/completions', openaiController.chatCompletions);

  return router;
}
