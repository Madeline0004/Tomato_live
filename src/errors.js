export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export const fail = (status, code, message, details) => { throw new AppError(status, code, message, details); };

export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function errorHandler(err, req, res, _next) {
  let { status, code, message, details } = err;
  if (err.name === 'ZodError') {
    [status, code, message] = [400, 'VALIDATION_ERROR', 'Invalid request'];
    details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  } else if (err.type === 'entity.parse.failed') {
    [status, code, message] = [400, 'INVALID_JSON', 'Body is not valid JSON'];
  } else if (err.code === '22P02') {
    [status, code, message] = [404, 'NOT_FOUND', 'Resource not found'];
  } else if (!(err instanceof AppError)) {
    console.error(err);
    [status, code, message, details] = [500, 'INTERNAL_ERROR', 'Something went wrong', undefined];
  }
  res.status(status).json({ error: { code, message, ...(details && { details }) } });
}
