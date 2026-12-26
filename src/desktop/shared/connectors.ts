/**
 * M3: provider/agent neutral connector contract.
 * Source evidence is never inferred from a provider's brand.
 * Only enabled connectors may collect; unsupported account login has no adapter.
 */
export type ConnectorMode = 'local_collector' | 'provider_api' | 'file_import' | 'manual';
export type ConnectorState = 'available' | 'requires_setup' | 'not_supported';
export type EvidenceKind = 'measured_local' | 'provider_reported' | 'estimated_visible_text' | 'manually_recorded';
export type MetricLane = 'activity' | 'allowance' | 'billing';
export interface ConnectorDefinition {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly mode: ConnectorMode;
  readonly state: ConnectorState;
  readonly evidence: EvidenceKind;
  readonly lanes: readonly MetricLane[];
  readonly requiresCredentials: boolean;
  readonly description: string;
}
export interface ConnectorContext {
  readonly accountAlias: string;
  readonly observedAt: string;
}
export interface ConnectorAdapter<Input, Result> {
  readonly definition: ConnectorDefinition;
  collect(context: ConnectorContext, input: Input): Promise<Result>;
}
export const createConnectorRegistry = (definitions: readonly ConnectorDefinition[]) => {
  const byId = new Map<string, ConnectorDefinition>();
  for (const def of definitions) {
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(def.id) || byId.has(def.id) ||
      def.label.length === 0 || def.provider.length === 0 || def.lanes.length === 0) {
      throw new Error('Invalid connector definition');
    }
    if (def.mode === 'file_import' && def.requiresCredentials) throw new Error('Invalid connector definition');
    if (def.state === 'not_supported' && def.requiresCredentials) throw new Error('Invalid connector definition');
    byId.set(def.id, Object.freeze({ ...def, lanes: Object.freeze([...def.lanes]) }));
  }
  return Object.freeze({
    list: (): readonly ConnectorDefinition[] => [...byId.values()],
    get: (id: string): ConnectorDefinition | undefined => byId.get(id),
  });
};

export const CONNECTORS = createConnectorRegistry([
  { id:'chatgpt-export', label:'ChatGPT conversation export', provider:'ChatGPT',
    mode:'file_import',state:'available',evidence:'estimated_visible_text',lanes:['activity'],
    requiresCredentials:false, description:'Local ZIP import. Counts visible conversation text only; not exact consumed tokens.' },
  { id:'hermes-local', label:'Hermes local history',provider:'Hermes',
    mode:'local_collector',state:'available',evidence:'measured_local',lanes:['activity'],
    requiresCredentials:false,description:'Existing local Hermes observations, when available.' },
  { id:'codex-local',label:'Codex local history',provider:'Codex',
    mode:'local_collector',state:'available',evidence:'measured_local',lanes:['activity'],
    requiresCredentials:false,description:'Existing local Codex observations, when available.' },
  { id:'openai-api',label:'OpenAI API reports',provider:'OpenAI',
    mode:'provider_api',state:'requires_setup',evidence:'provider_reported',lanes:['activity','billing'],
    requiresCredentials:true,description:'API platform reporting; not ChatGPT subscription allowances.' },
  { id:'anthropic-api',label:'Anthropic API reports',provider:'Anthropic',
    mode:'provider_api',state:'requires_setup',evidence:'provider_reported',lanes:['activity','billing'],
    requiresCredentials:true,description:'Organization-level API reporting with scoped access.' },
  { id:'xai-api',label:'xAI API reports',provider:'xAI',
    mode:'provider_api',state:'requires_setup',evidence:'provider_reported',lanes:['activity','billing'],
    requiresCredentials:true,description:'Management API reporting; not Grok consumer subscription.' },
  { id:'subscription-manual',label:'AI subscriptions (manual)',provider:'Any',
    mode:'manual',state:'available',evidence:'manually_recorded',lanes:['allowance'],
    requiresCredentials:false,description:'Account-specific allowance snapshots for any provider, model or agent.' },
] as const);
