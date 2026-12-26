import {useState} from 'react';
import type {FormEvent} from 'react';
import {formatSystemStamp} from '../../shared/common.ts';
import {SUBSCRIPTION_UNITS} from '../../shared/subscription-ledger-types.ts';
import type {
  SubscriptionProfile, SubscriptionProfileInput, SubscriptionReading, SubscriptionReadingInput,
} from '../../shared/subscription-ledger-types.ts';
import {getTheme} from '../neon/theme.ts';

/** Mutation callbacks resolve only after refreshing the displayed ledger. */
export interface SubscriptionLedgerActions {
  readonly onUpdateProfile?: (id: string, input: SubscriptionProfileInput) => Promise<void>;
  readonly onDeleteProfile?: (id: string) => Promise<void>;
  readonly onUpdateReading?: (id: string, input: SubscriptionReadingInput) => Promise<void>;
  readonly onDeleteReading?: (id: string) => Promise<void>;
}

type Editor = {action: 'edit-profile' | 'delete-profile'} | {action: 'edit-reading' | 'delete-reading'; id: string};
const localReset = (resetAt: string | undefined): string => {
  if (!resetAt) return '';
  const instant = new Date(resetAt);
  return new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000).toISOString().slice(0, -1);
};

export function SubscriptionLedgerControls({
  profile, displayAccount, readings, privacyRedaction, isDark, busy, setBusy,
  onUpdateProfile, onDeleteProfile, onUpdateReading, onDeleteReading,
}: SubscriptionLedgerActions & {
  profile: SubscriptionProfile;
  displayAccount: string;
  readings: readonly SubscriptionReading[];
  privacyRedaction: boolean;
  isDark: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const t = getTheme(isDark);
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [error, setError] = useState('');
  const [readingUnit, setReadingUnit] = useState<SubscriptionReadingInput['unit']>('percent');
  const selectEditor = (next: Editor | null) => {setError(''); setEditor(next);};
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
      setEditor(null);
    } catch {
      setError('Could not verify the ledger change. Check the values and refresh before retrying.');
    } finally {
      setBusy(false);
    }
  };
  const text = (fields: FormData, name: string) => String(fields.get(name) ?? '').trim();
  const submitProfile = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onUpdateProfile || busy) return;
    const fields = new FormData(event.currentTarget);
    void run(() => onUpdateProfile(profile.id, {
      provider: text(fields, 'provider'), plan: text(fields, 'plan'),
      accountLabel: text(fields, 'accountLabel') || (privacyRedaction ? profile.accountLabel : ''),
    }));
  };
  const submitReading = (event: FormEvent<HTMLFormElement>, reading: SubscriptionReading) => {
    event.preventDefault();
    if (!onUpdateReading || busy) return;
    const fields = new FormData(event.currentTarget);
    const valueText = text(fields, 'value');
    const value = Number(valueText);
    const limitText = text(fields, 'limit');
    const limit = readingUnit === 'percent' || !limitText ? undefined : Number(limitText);
    const reset = text(fields, 'resetAt');
    const resetMs = reset ? Date.parse(reset) : undefined;
    if (!valueText || !Number.isFinite(value) || value < 0 || value > (readingUnit === 'percent' ? 100 : 1_000_000_000_000) ||
      (limit !== undefined && (!Number.isFinite(limit) || limit <= 0 || limit > 1_000_000_000_000))) {
      setError('Enter a valid reading and, if supplied, a positive limit.');
      return;
    }
    if (resetMs !== undefined && !Number.isFinite(resetMs)) {
      setError('Enter a valid local reset date and time.');
      return;
    }
    // Keep the original instant for an unchanged local value, including on a DST overlap.
    const resetAt = resetMs === undefined ? undefined : reading.resetAt && resetMs === Date.parse(localReset(reading.resetAt))
      ? reading.resetAt : new Date(resetMs).toISOString();
    const model = text(fields, 'model');
    const agent = text(fields, 'agent');
    void run(() => onUpdateReading(reading.id, {
      subscriptionId: profile.id, metricLabel: text(fields, 'metricLabel'), windowLabel: text(fields, 'windowLabel'),
      measure: text(fields, 'measure') === 'remaining' ? 'remaining' : 'used', unit: readingUnit, value,
      ...(limit === undefined ? {} : {limit}), ...(resetAt ? {resetAt} : {}), ...(model ? {model} : {}), ...(agent ? {agent} : {}),
    }));
  };

  const buttonClass = 'rounded border px-2 py-1 surface-interactive disabled:opacity-50';
  const buttonStyle = {borderColor: t.border, color: t.textSecondary};
  const actionButton = (label: string, click: () => void, disabled = false) => (
    <button type="button" className={buttonClass} style={buttonStyle} disabled={busy || disabled} onClick={click}>{label}</button>
  );
  const cancel = () => actionButton('Cancel', () => selectEditor(null));
  const confirmation = (description: string, label: string, remove: () => Promise<void>) => (
    <div className="space-y-1.5">
      <p>{description}</p>
      <div className="flex gap-2">{actionButton(label, () => {void run(remove);})}{cancel()}</div>
    </div>
  );
  const inputClass = 'block w-full rounded border px-2 py-1';
  const inputStyle = {backgroundColor: t.input, borderColor: t.border, color: t.textPrimary};
  const submit = (label: string) => <button type="submit" className={buttonClass} style={buttonStyle} disabled={busy}>{label}</button>;

  return <div className="space-y-2 text-xs" style={{color: t.textSecondary}}>
    <button type="button" className={buttonClass} style={buttonStyle} aria-expanded={open} disabled={busy}
      onClick={() => {setOpen(!open); selectEditor(null);}}>Manage ledger</button>
    {open && <div className="space-y-3 border-t pt-2" style={{borderColor: t.borderSubtle}}>
      <div className="flex flex-wrap gap-2 items-center">
        {onUpdateProfile && actionButton('Edit profile', () => selectEditor({action: 'edit-profile'}))}
        {onDeleteProfile && actionButton('Delete profile', () => selectEditor({action: 'delete-profile'}), readings.length !== 0)}
        {onDeleteProfile && readings.length > 0 && <span>Delete all readings before deleting this profile.</span>}
      </div>
      {editor?.action === 'edit-profile' && onUpdateProfile && <form className="space-y-2" onSubmit={submitProfile}>
        <fieldset disabled={busy} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label>Provider / service<input required maxLength={64} name="provider" defaultValue={profile.provider} className={inputClass} style={inputStyle}/></label>
          <label>Plan tier<input required maxLength={64} name="plan" defaultValue={profile.plan} className={inputClass} style={inputStyle}/></label>
          <label key={String(privacyRedaction)}>Account alias<input required={!privacyRedaction} maxLength={48} name="accountLabel"
            defaultValue={privacyRedaction ? '' : profile.accountLabel} placeholder={privacyRedaction ? 'Leave blank to keep current alias' : undefined}
            className={inputClass} style={inputStyle}/></label>
        </fieldset>
        <div className="flex gap-2">{submit('Save profile changes')}{cancel()}</div>
      </form>}
      {editor?.action === 'delete-profile' && onDeleteProfile && readings.length === 0 &&
        confirmation(`Permanently delete the local profile for ${displayAccount}?`, 'Confirm profile deletion', () => onDeleteProfile(profile.id))}
      {(onUpdateReading || onDeleteReading) && <div className="space-y-2">
        <h4 className="font-semibold">Reading history (including ROI)</h4>
        {readings.length === 0 && <p>No readings recorded.</p>}
        {readings.map((reading) => <div key={reading.id} className="space-y-2 border-t pt-2" style={{borderColor: t.borderSubtle}}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{reading.metricLabel} · {reading.windowLabel} · {reading.value} {reading.unit} ({reading.measure}) · {formatSystemStamp(reading.observedAt)}
              {reading.model ? ` · ${reading.model}` : ''}{reading.agent ? ` · ${reading.agent}` : ''}</span>
            <div className="flex gap-2">
              {onUpdateReading && actionButton('Edit reading', () => {setReadingUnit(reading.unit); selectEditor({action: 'edit-reading', id: reading.id});})}
              {onDeleteReading && actionButton('Delete reading', () => selectEditor({action: 'delete-reading', id: reading.id}))}
            </div>
          </div>
          {editor?.action === 'edit-reading' && editor.id === reading.id && onUpdateReading &&
            <form className="space-y-2" onSubmit={(e) => submitReading(e, reading)}>
              <fieldset disabled={busy} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label>Metric<input required name="metricLabel" maxLength={72} defaultValue={reading.metricLabel} className={inputClass} style={inputStyle}/></label>
                <label>Window<input required name="windowLabel" maxLength={72} defaultValue={reading.windowLabel} className={inputClass} style={inputStyle}/></label>
                <label>Measure<select name="measure" defaultValue={reading.measure} className={inputClass} style={inputStyle}>
                  <option value="used">Used</option><option value="remaining">Remaining</option>
                </select></label>
                <label>Unit<select name="unit" value={readingUnit} onChange={(e) => setReadingUnit(e.target.value as SubscriptionReadingInput['unit'])} className={inputClass} style={inputStyle}>
                  {SUBSCRIPTION_UNITS.map((unit) => <option key={unit}>{unit}</option>)}
                </select></label>
                <label>Value<input required type="number" name="value" min="0" max={readingUnit === 'percent' ? 100 : 1_000_000_000_000} step="any"
                  defaultValue={reading.value} className={inputClass} style={inputStyle}/></label>
                <label>Limit (optional)<input type="number" name="limit" min="0" max="1000000000000" step="any" disabled={readingUnit === 'percent'}
                  defaultValue={reading.limit} className={inputClass} style={inputStyle}/></label>
                <label>Model (optional)<input name="model" maxLength={64} defaultValue={reading.model} className={inputClass} style={inputStyle}/></label>
                <label>Agent (optional)<input name="agent" maxLength={64} defaultValue={reading.agent} className={inputClass} style={inputStyle}/></label>
                <label>Reset date/time (local, optional)<input type="datetime-local" name="resetAt" step="any"
                  defaultValue={localReset(reading.resetAt)} className={inputClass} style={inputStyle}/></label>
              </fieldset>
              <div className="flex gap-2">{submit('Save reading changes')}{cancel()}</div>
            </form>}
          {editor?.action === 'delete-reading' && editor.id === reading.id && onDeleteReading &&
            confirmation(`Permanently delete this ${reading.metricLabel} reading?`, 'Confirm reading deletion', () => onDeleteReading(reading.id))}
        </div>)}
      </div>}
      {error && <p role="alert" style={{color: t.danger}}>{error}</p>}
    </div>}
  </div>;
}
