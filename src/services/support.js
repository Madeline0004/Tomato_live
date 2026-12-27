import { query } from '../db.js';
import { config } from '../config.js';
import { snapshot } from './orders.js';

const minutes = (from, to = Date.now()) => (from ? Math.round((new Date(to) - new Date(from)) / 60000) : 0);

/** Rule-based, so the reason is reproducible and can never contradict the data. */
export function classifyDelay(o, offersMade = 0) {
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return minutes(o.created_at, o.delivered_at) > 45 ? 'LATE_DELIVERY' : 'ON_TIME';
  if (o.status === 'PLACED') {
    if (minutes(o.created_at) < 5) return 'ON_TIME';
    return o.paid_at ? 'RESTAURANT_NOT_ACCEPTING' : 'AWAITING_PAYMENT';
  }
  if (o.status === 'ACCEPTED') return minutes(o.accepted_at) > 20 ? 'KITCHEN_SLOW' : 'ON_TIME';
  if (o.status === 'READY') {
    if (!o.rider_id && minutes(o.ready_at) >= 2) return offersMade ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE';
    return minutes(o.ready_at) > 15 ? 'PICKUP_DELAY' : 'ON_TIME';
  }
  return minutes(o.picked_up_at) > 30 ? 'SLOW_IN_TRANSIT' : 'ON_TIME';
}

export async function delayReason(o) {
  const { rows: [r] } = await query('SELECT count(*)::int AS n FROM offers WHERE order_id=$1', [o.id]);
  const reason = classifyDelay(o, r.n);
  await query('UPDATE orders SET delay_reason=$2 WHERE id=$1', [o.id, reason]);
  return reason;
}

// Tools take no arguments: they are bound to the one order the caller is allowed to see.
const toolsFor = (order) => ({
  get_order_status: async () => ({
    ...(await snapshot(order)),
    payment_status: order.paid_at ? 'PAID' : 'PENDING',
    minutes_since_placed: minutes(order.created_at),
  }),
  get_delay_reason: async () => ({ delay_reason: await delayReason(order) }),
});

const DESCRIPTIONS = {
  get_order_status: 'Current status, rider location, ETA and payment state of the customer order.',
  get_delay_reason: 'Classified reason why the order is late, or ON_TIME.',
};

function template(status, delay) {
  const eta = status.eta_seconds == null ? '' : ` Estimated arrival in about ${Math.ceil(status.eta_seconds / 60)} min.`;
  const why = delay.delay_reason === 'ON_TIME' ? 'No delay detected.'
    : `Delay reason: ${delay.delay_reason.replaceAll('_', ' ').toLowerCase()}.`;
  return `Your order status is ${status.status}.${eta} ${why}`;
}

/** True if the text names an order status (in capitals or plain words) other than the real one. */
const contradicts = (text, actual) =>
  ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
    .some((s) => s !== actual && new RegExp(`\\b${s.replace('_', '[_ ]')}\\b`, 'i').test(text));

async function askLlm(question, tools, used) {
  const messages = [{ role: 'user', content: question }];
  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: config.llmModel,
        max_tokens: 1000,
        system: 'You are food delivery support. Always call the tools before answering and state only facts they return. Never guess a status, time or reason.',
        tools: Object.keys(tools).map((name) => ({ name, description: DESCRIPTIONS[name], input_schema: { type: 'object', properties: {} } })),
        messages,
      }),
    });
    if (!res.ok) throw new Error(`LLM returned ${res.status}`);
    const reply = await res.json();
    const calls = reply.content.filter((b) => b.type === 'tool_use');
    if (!calls.length) return reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const results = [];
    for (const call of calls) {
      if (!tools[call.name]) throw new Error('Unknown tool');
      used.add(call.name);
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(await tools[call.name]()) });
    }
    messages.push({ role: 'assistant', content: reply.content }, { role: 'user', content: results });
  }
  throw new Error('Too many tool turns');
}

export async function answer(order, question) {
  const tools = toolsFor(order);
  const status = await tools.get_order_status();
  const delay = await tools.get_delay_reason();
  let text = template(status, delay);
  let source = 'template';
  const used = new Set();
  if (config.anthropicKey) {
    try {
      const llm = await askLlm(question, tools, used);
      if (used.has('get_order_status') && llm && !contradicts(llm, status.status)) [text, source] = [llm, 'llm'];
    } catch (e) {
      console.error('support LLM failed, using template:', e.message);
    }
  }
  return {
    order_id: order.id,
    answer: text,
    status: status.status,
    eta_seconds: status.eta_seconds,
    delay_reason: delay.delay_reason,
    source,
    tool_calls: source === 'llm' ? [...used] : Object.keys(tools),
  };
}
