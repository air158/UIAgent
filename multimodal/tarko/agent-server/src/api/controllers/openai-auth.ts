import { Request, Response, NextFunction } from 'express';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';

export function openaiAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!OPENAI_API_KEY) {
    next();
    return;
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    res.status(401).json({ error: 'Missing Authorization header' });
    return;
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    res.status(401).json({ error: 'Invalid Authorization header format. Expected: Bearer <key>' });
    return;
  }

  const token = parts[1];
  if (token !== OPENAI_API_KEY) {
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }

  next();
}
