import express from 'express';
import * as openaiController from '../controllers/openai';
import { openaiAuthMiddleware } from '../controllers/openai-auth';

export function registerOpenAIRoutes(app: express.Application): void {
  app.get('/v1/models', openaiAuthMiddleware, openaiController.listModels);
  app.post('/v1/chat/completions', openaiAuthMiddleware, (req, res) => {
    if (req.body?.stream) {
      return openaiController.streamingChatCompletions(req, res);
    }
    return openaiController.chatCompletions(req, res);
  });
  app.post('/v1/completions', openaiAuthMiddleware, openaiController.completions);
}
