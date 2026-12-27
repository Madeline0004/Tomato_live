import express from 'express';
import bcrypt from 'bcryptjs';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';
import { migrate, query } from './db.js';
import { api } from './routes/api.js';
import { errorHandler, fail } from './errors.js';
import { openapi } from './openapi.js';
import { startTracking } from './services/tracking.js';
import { startWorker } from './worker.js';

const app = express();
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.get('/health', (_req, res) => res.json({ ok: true }));
app.get('/openapi.json', (_req, res) => res.json(openapi));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.use('/api', api);
app.use(() => fail(404, 'NOT_FOUND', 'Route not found'));
app.use(errorHandler);

await migrate();
if (config.adminEmail && config.adminPassword) {
  await query(
    "INSERT INTO users (role,name,email,password_hash) VALUES ('admin','admin',$1,$2) ON CONFLICT (email) DO NOTHING",
    [config.adminEmail.toLowerCase(), await bcrypt.hash(config.adminPassword, 10)]);
}
startTracking();
if (config.runWorker) startWorker();
app.listen(config.port, () => console.log(`Tomato Live on :${config.port} (docs at /docs)`));
