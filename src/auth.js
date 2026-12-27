import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { AppError, fail } from './errors.js';

export const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '24h' });

// Stateless: no database hit, which keeps the location ping path cheap.
export const auth = (...roles) => (req, _res, next) => {
  // EventSource cannot set headers, so the SSE route may pass ?token=
  const token = req.headers.authorization?.replace(/^Bearer /i, '') || (req.path.endsWith('/track') && req.query.token);
  if (!token) return next(new AppError(401, 'UNAUTHORIZED', 'Missing token'));
  try {
    const claims = jwt.verify(token, config.jwtSecret);
    req.user = { id: claims.sub, role: claims.role };
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
  }
  if (roles.length && !roles.includes(req.user.role)) return next(new AppError(403, 'FORBIDDEN', 'Your role cannot do this'));
  next();
};

export function assertSelf(req, riderId) {
  if (req.user.role !== 'admin' && req.user.id !== riderId) fail(403, 'FORBIDDEN', 'Not your rider account');
}
