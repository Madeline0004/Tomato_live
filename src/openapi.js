const str = { type: 'string' };
const number = { type: 'number' };
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat: number, lng: number });
const param = (name, where = 'path') => ({ name, in: where, required: true, schema: str });

const op = (method, path, summary, { body, secure = true, headers = [], ok = 200 } = {}) => [method, path, {
  summary,
  parameters: [...[...path.matchAll(/{(\w+)}/g)].map((m) => param(m[1])), ...headers.map((h) => param(h, 'header'))],
  ...(body && { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
  ...(!secure && { security: [] }),
  responses: {
    [ok]: { description: 'Success' },
    default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
  },
}];

const routes = [
  op('post', '/api/auth/register', 'Register', { secure: false, ok: 201, body: obj({ email: str, password: str, name: str, role: str, location: point, capacity: number }, ['email', 'password', 'name', 'role']) }),
  op('post', '/api/auth/login', 'Login', { secure: false, body: obj({ email: str, password: str }) }),
  op('post', '/api/orders', 'Create order (idempotent)', { ok: 201, headers: ['Idempotency-Key'], body: obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, quantity: number, price: number }) }, delivery_location: point }, ['restaurant_id']) }),
  op('get', '/api/orders/{id}', 'Get order'),
  op('post', '/api/orders/{id}/status', 'Change status', { body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }),
  op('get', '/api/orders/{id}/track', 'Live tracking (SSE): snapshot, status, location, payment events. Accepts ?token='),
  op('post', '/api/riders/{id}/location', 'Location ping (every 5 s)', { body: point }),
  op('get', '/api/riders/{id}/offers', 'Open offers for a rider'),
  op('post', '/api/riders/{id}/offers/{offerId}/accept', 'Accept an offer'),
  op('post', '/api/payments/webhook', 'Signed payment webhook', { secure: false, headers: ['X-Signature'], body: obj({ id: str, type: str, data: obj({ order_id: str, amount: number }) }) }),
  op('post', '/api/support/ask', 'AI support', { body: obj({ order_id: str, question: str }, ['question']) }),
  op('get', '/api/ops/delays', 'Delay reasons (admin)'),
  op('post', '/api/eval/actors', 'Test actors (EVAL_ENABLED only)', { secure: false, body: obj({ riders: number, restaurants: number, customers: number, near: point, rider_capacity: number }, ['near']) }),
];

const paths = {};
for (const [method, path, spec] of routes) (paths[path] ??= {})[method] = spec;

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '1.0.0' },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Error: obj({ error: obj({ code: str, message: str }) }) },
  },
  security: [{ bearer: [] }],
  paths,
};
