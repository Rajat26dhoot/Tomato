import { config } from '../../shared/config.js';
import { Errors } from '../../shared/errors.js';
import { recordAuditEvent } from '../../shared/redis/auditStream.js';
import type { JwtPayload } from '../auth/auth.types.js';
import {
  classifyOrderDelay,
  executeSupportTool,
  SUPPORT_TOOL_DEFINITIONS,
  toolGetDispatchAttempts,
  toolGetOrderState,
  toolGetOrderTimeline,
  toolGetRiderLocationAndEta,
  type DelayClassification,
} from './support.tools.js';

export interface SupportAskResponse {
  answer: string;
  grounded_status: string;
  eta_seconds: number | null;
  delay_classification: DelayClassification;
  tools_called: string[];
  provider: 'gemini' | 'deterministic-tool-engine';
}

function formatEta(etaSeconds: number | null): string {
  if (etaSeconds === null || etaSeconds === undefined) return 'unavailable right now';
  if (etaSeconds <= 0) return 'arriving now';
  const mins = Math.ceil(etaSeconds / 60);
  return mins <= 1 ? 'less than 1 minute' : `about ${mins} minutes (${etaSeconds}s)`;
}

function buildDeterministicAnswer(
  question: string,
  orderState: NonNullable<Awaited<ReturnType<typeof toolGetOrderState>>>,
  riderInfo: Awaited<ReturnType<typeof toolGetRiderLocationAndEta>>,
  dispatchInfo: Awaited<ReturnType<typeof toolGetDispatchAttempts>>,
  delayClass: DelayClassification,
): string {
  const shortId = orderState.id.slice(0, 8);
  const etaText = formatEta(riderInfo.eta_seconds ?? orderState.eta_seconds);
  const isLateQuestion = /late|delay|slow|why|wait|long|issue|problem/i.test(question);

  if (orderState.status === 'DELIVERED') {
    return `Your order #${shortId} from ${orderState.restaurant_name} has been DELIVERED. Total charged: $${orderState.total.toFixed(2)}.`;
  }

  if (orderState.status === 'CANCELLED') {
    return `Your order #${shortId} from ${orderState.restaurant_name} has been CANCELLED. No active rider is assigned.`;
  }

  if (delayClass === 'PAYMENT_PENDING') {
    return `Your order #${shortId} at ${orderState.restaurant_name} is currently PLACED and awaiting payment confirmation (payment status: PENDING). Once payment succeeds, the restaurant can accept and begin preparation.`;
  }

  if (orderState.status === 'PLACED' && orderState.payment_status === 'PAID') {
    return `Payment is confirmed (PAID) for order #${shortId} at ${orderState.restaurant_name}. Waiting for the restaurant to accept your order. Current estimated ETA: ${etaText}.`;
  }

  if (orderState.status === 'ACCEPTED') {
    const extra =
      delayClass === 'KITCHEN_PREP_DELAY'
        ? ' Kitchen preparation is taking slightly longer than average.'
        : ' The kitchen is currently preparing your food.';
    return `Your order #${shortId} is ACCEPTED by ${orderState.restaurant_name}.${extra} Estimated delivery ETA: ${etaText}.`;
  }

  if (orderState.status === 'READY' && !orderState.assigned_rider_id) {
    if (delayClass === 'DISPATCH_TIMEOUT_CASCADE') {
      return `Your order #${shortId} is READY at ${orderState.restaurant_name}, and our dispatch system is cascading to the next nearest rider after ${dispatchInfo.expired_count} expired and ${dispatchInfo.declined_count} declined offer(s) across ${dispatchInfo.total_attempts} attempt(s). Estimated ETA once assigned: ${etaText}.`;
    }
    if (delayClass === 'NO_RIDERS_AVAILABLE') {
      return `Your order #${shortId} is READY at ${orderState.restaurant_name}, and we are actively expanding the search radius to locate an available nearby rider. No riders are currently assigned yet.`;
    }
    return `Your order #${shortId} is READY at ${orderState.restaurant_name}. An offer has been sent to the nearest available rider (${dispatchInfo.pending_count} pending offer). ETA: ${etaText}.`;
  }

  if (delayClass === 'RIDER_OFFLINE' && riderInfo.rider) {
    return `Alert: Your order #${shortId} is ${orderState.status}, and assigned rider ${riderInfo.rider.name} has missed recent GPS heartbeats (appears offline). Our ops sweeper is monitoring and will assist reassignment if needed.`;
  }

  if (orderState.status === 'READY' && riderInfo.rider) {
    return `Your order #${shortId} is READY and assigned to rider ${riderInfo.rider.name} who is ${riderInfo.distance_to_target_km ?? '?'} km from ${orderState.restaurant_name} for pickup${orderState.batch_id ? ' (batched route)' : ''}. Estimated total ETA: ${etaText}.`;
  }

  if (orderState.status === 'PICKED_UP' && riderInfo.rider) {
    const latLng =
      riderInfo.rider.lat != null && riderInfo.rider.lng != null
        ? ` near (${riderInfo.rider.lat.toFixed(4)}, ${riderInfo.rider.lng.toFixed(4)})`
        : '';
    const lateNote =
      isLateQuestion && delayClass === 'TRANSIT_DELAY'
        ? ' Your delivery is experiencing a transit delay due to longer route ETA.'
        : isLateQuestion
          ? ' Your delivery is currently progressing normally on time.'
          : '';
    return `Your order #${shortId} is PICKED_UP and on the way! Rider ${riderInfo.rider.name}${latLng} is ${riderInfo.distance_to_target_km ?? '?'} km away at ~${Math.round(riderInfo.rider.speed_kmh)} km/h.${lateNote} Live ETA: ${etaText}.`;
  }

  return `Your order #${shortId} is currently in status ${orderState.status} (payment: ${orderState.payment_status}). ETA: ${etaText}.`;
}

interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

const GEMINI_FUNCTION_DECLARATIONS = SUPPORT_TOOL_DEFINITIONS.map((t) => ({
  name: t.function.name,
  description: t.function.description,
  parameters: {
    type: 'OBJECT',
    properties: {
      order_id: { type: 'STRING' },
    },
    required: t.function.parameters.required,
  },
}));

async function callGeminiWithTools(
  orderId: string,
  question: string,
  toolsCalled: string[],
): Promise<string | null> {
  if (!config.GEMINI_API_KEY) return null;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`;
  const contents: GeminiContent[] = [
    {
      role: 'user',
      parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
    },
  ];

  // Up to 3 tool-calling rounds
  for (let round = 0; round < 3; round++) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: [
                'You are Tomato Support AI. You MUST call tools to verify live PostgreSQL and Redis state before answering.',
                'NEVER invent, assume, or guess order status, preparation, rider assignment, rider location, or ETA.',
                'Follow the exact order lifecycle facts:',
                '- If status is PLACED and payment_status is PENDING: the order is awaiting payment confirmation (it is NOT being prepared and NO rider is being assigned yet).',
                '- If status is PLACED and payment_status is PAID: payment is confirmed and the order is waiting for the restaurant to accept it.',
                '- If status is ACCEPTED: the restaurant is preparing the food (rider dispatch starts only once READY).',
                '- If status is READY and assigned_rider_id is null: food is ready and dispatch is searching for or offering to a nearby rider.',
                '- If status is READY and assigned_rider_id is set: a rider is assigned and heading to pick up the order.',
                '- If status is PICKED_UP: the rider has picked up the order and is on the way.',
                '- If status is DELIVERED or CANCELLED: state that exact terminal status.',
                'Always state the exact status from getOrderState verbatim. Be concise, accurate, and empathetic.',
              ].join('\n'),
            },
          ],
        },
        contents,
        tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
        toolConfig: {
          functionCallingConfig: {
            mode: round === 0 ? 'ANY' : 'AUTO',
          },
        },
        generationConfig: {
          temperature: 0.1,
        },
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          role?: 'model';
          parts?: GeminiPart[];
        };
      }>;
    };

    const candidateContent = data.candidates?.[0]?.content;
    const parts = candidateContent?.parts ?? [];
    if (parts.length === 0) return null;

    const functionCalls = parts.filter((p) => p.functionCall?.name);
    if (functionCalls.length > 0) {
      contents.push({
        role: 'model',
        parts,
      });

      const responseParts: GeminiPart[] = [];
      for (const part of functionCalls) {
        const fc = part.functionCall!;
        const argOrderId =
          typeof fc.args?.order_id === 'string' && fc.args.order_id.length > 0
            ? fc.args.order_id
            : orderId;
        const toolResult = await executeSupportTool(fc.name, { order_id: argOrderId });
        if (!toolsCalled.includes(fc.name)) {
          toolsCalled.push(fc.name);
        }
        responseParts.push({
          functionResponse: {
            name: fc.name,
            // Gemini requires functionResponse.response to be a JSON object
            response:
              toolResult && typeof toolResult === 'object' && !Array.isArray(toolResult)
                ? (toolResult as Record<string, unknown>)
                : { result: toolResult },
          },
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts,
      });
      continue;
    }

    const textReply = parts
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    if (textReply) {
      return textReply;
    }
  }

  return null;
}

export async function askSupportAgent(
  orderId: string,
  question: string,
  user?: JwtPayload,
): Promise<SupportAskResponse> {
  const toolsCalled: string[] = [];

  // Always ground directly via real DB/Redis tools so status & delay classification are 100% authoritative
  const orderState = await toolGetOrderState(orderId);
  toolsCalled.push('getOrderState');

  if (!orderState) {
    throw Errors.notFound('Order', orderId);
  }

  if (user && user.role !== 'admin' && orderState.customer_id !== user.sub) {
    throw Errors.forbidden('You do not have access to this order');
  }

  const [timeline, riderInfo, dispatchInfo] = await Promise.all([
    toolGetOrderTimeline(orderId),
    toolGetRiderLocationAndEta(orderId),
    toolGetDispatchAttempts(orderId),
  ]);
  toolsCalled.push('getOrderTimeline', 'getRiderLocationAndEta', 'getDispatchAttempts');

  const delayClass = classifyOrderDelay(orderState, riderInfo, dispatchInfo);
  const effectiveEta = riderInfo.eta_seconds ?? orderState.eta_seconds ?? null;

  let answer: string | null = null;
  let provider: SupportAskResponse['provider'] = 'deterministic-tool-engine';

  if (config.GEMINI_API_KEY) {
    try {
      const llmReply = await callGeminiWithTools(orderId, question, toolsCalled);
      if (llmReply) {
        answer = llmReply;
        provider = 'gemini';
      }
    } catch {
      // Fallback cleanly to deterministic grounded answer
    }
  }

  if (!answer) {
    answer = buildDeterministicAnswer(question, orderState, riderInfo, dispatchInfo, delayClass);
  }

  await recordAuditEvent({
    category: 'SUPPORT',
    event_type: 'SUPPORT_DIAGNOSIS',
    severity: delayClass === 'ON_TIME' ? 'info' : 'warn',
    order_id: orderId,
    message: `AI Support diagnosed order ${orderId.slice(0, 8)} as ${delayClass} (${provider}, ${timeline.length} timeline events)`,
    metadata: {
      question,
      delay_classification: delayClass,
      grounded_status: orderState.status,
      tools_called: toolsCalled,
    },
  });

  return {
    answer,
    grounded_status: orderState.status,
    eta_seconds: effectiveEta,
    delay_classification: delayClass,
    tools_called: toolsCalled,
    provider,
  };
}
