export type ConversationTurnStatus = 'queued' | 'running' | 'waiting_confirmation' | 'succeeded' | 'failed' | 'cancelled';
export type ConversationActionStatus = 'pending' | 'succeeded' | 'failed';
export type ConversationEventType = 'turn_started' | 'tool_started' | 'tool_succeeded' | 'confirmation_required' | 'turn_succeeded' | 'turn_failed' | 'turn_cancelled';
export type ConversationCallStatus = 'started' | 'completed' | 'failed';
export type ConversationUsageStatus = 'pending' | 'known' | 'unknown';

export interface ConversationTurnRecord {
  id: string;
  restaurant_id: string;
  requesting_user_id: string;
  session_id: string;
  idempotency_key: string;
  request_fingerprint: string;
  message: string;
  asset_ids: string[];
  image_consent: boolean;
  public_assets_confirmed: boolean;
  input_snapshot: Record<string, unknown>;
  status: ConversationTurnStatus;
  lease_token: string | null;
  lease_expires_at: Date | null;
  error_code: string | null;
  reply: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConversationActionRecord {
  id: string;
  turn_id: string;
  restaurant_id: string;
  action_index: number;
  tool_name: string;
  arguments: unknown;
  status: ConversationActionStatus;
  result: unknown;
  created_at: Date;
  updated_at: Date;
}

export interface ConversationEventRecord {
  id: string;
  turn_id: string;
  restaurant_id: string;
  sequence: string;
  event_type: ConversationEventType;
  payload: unknown;
  created_at: Date;
}

export interface ConversationCallRecord {
  id: string;
  turn_id: string;
  restaurant_id: string;
  call_index: number;
  runner_token: string;
  status: ConversationCallStatus;
  usage_status: ConversationUsageStatus;
  prompt_tokens: string | number | null;
  completion_tokens: string | number | null;
  total_tokens: string | number | null;
  elapsed_ms: string | number | null;
  error_code: string | null;
  response: unknown;
  created_at: Date;
  finished_at: Date | null;
}

export interface ConversationActionView {
  id: string;
  action_index: number;
  tool_name: string;
  arguments: unknown;
  status: ConversationActionStatus;
  result: unknown;
}

export interface ConversationTurnView {
  id: string;
  restaurant_id: string;
  requesting_user_id: string;
  message: string;
  asset_ids: string[];
  image_consent: boolean;
  public_assets_confirmed: boolean;
  status: ConversationTurnStatus;
  error_code: string | null;
  reply: string | null;
  created_at: string;
  updated_at: string;
  actions: ConversationActionView[];
}

export interface ConversationEventView {
  sequence: string;
  type: ConversationEventType;
  payload: unknown;
  turn_id: string;
}

export interface ConversationState {
  turns: ConversationTurnView[];
  events: ConversationEventView[];
  next_cursor: string | null;
  model_configured: boolean;
  usage: {
    calls: number;
    known_calls: number;
    unknown_calls: number;
    total_tokens: number | null;
  };
}
