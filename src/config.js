const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSec: num(env.WEBHOOK_TOLERANCE_SECONDS, 300),
  evalEnabled: env.EVAL_ENABLED === 'true',
  runWorker: env.RUN_WORKER !== 'false',
  offerTtlSec: num(env.OFFER_TTL_SECONDS, 30),
  riderOfflineSec: num(env.RIDER_OFFLINE_SECONDS, 60),
  radiusKm: num(env.DISPATCH_RADIUS_KM, 5),
  reofferCooldownSec: num(env.REOFFER_COOLDOWN_SECONDS, 120),
  riderSpeedKmh: num(env.RIDER_SPEED_KMH, 20),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  anthropicKey: env.ANTHROPIC_API_KEY,
  llmModel: env.LLM_MODEL || 'claude-haiku-5-5',
};

if (env.NODE_ENV === 'production' && !env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
