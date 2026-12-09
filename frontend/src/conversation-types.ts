// 仅对应公开 JSON 视图；不导入后端运行时或带 Date 的数据库记录。
export type ConversationTurnStatus = 'queued' | 'running' | 'waiting_confirmation' | 'succeeded' | 'failed' | 'cancelled';
export type ConversationActionStatus = 'pending' | 'succeeded' | 'failed';
export type ConversationEventType = 'turn_started' | 'tool_started' | 'tool_succeeded' | 'confirmation_required' | 'turn_succeeded' | 'turn_failed' | 'turn_cancelled';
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
  usage: { calls: number; known_calls: number; unknown_calls: number; total_tokens: number | null };
}
export interface ConversationTurnInput {
  message: string;
  asset_ids: string[];
  image_consent: boolean;
  public_assets_confirmed: boolean;
  expected_restaurant_revision: number;
  expected_menu_revision: number;
}
export interface ConversationAccepted { turn_id: string; status: ConversationTurnStatus }
export type ConversationAttempt =
  | { kind: 'turn'; restaurantId: string; key: string; body: ConversationTurnInput }
  | { kind: 'confirm'; restaurantId: string; turnId: string; body: { action_id: string } }
  | { kind: 'cancel'; restaurantId: string; turnId: string; body: Record<string, never> };
