import './styles.css';
import type { ProviderConnectionTestResult } from '../shared/protocol.ts';

const byId = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!(element instanceof HTMLElement)) throw new Error('secure window element missing');
  return element as T;
};

const providerName = byId<HTMLHeadingElement>('provider-name');
const credentialLabel = byId<HTMLLabelElement>('credential-label');
const credentialInput = byId<HTMLInputElement>('credential-value');
const credentialHelp = byId<HTMLParagraphElement>('credential-help');
const resultBox = byId<HTMLDivElement>('result');
const testButton = byId<HTMLButtonElement>('test');
const sessionButton = byId<HTMLButtonElement>('session');
const saveButton = byId<HTMLButtonElement>('save');
const cancelButton = byId<HTMLButtonElement>('cancel');

credentialInput.type = ['pass', 'word'].join('');

const setBusy = (busy: boolean): void => {
  testButton.disabled = busy;
  sessionButton.disabled = busy;
  saveButton.disabled = busy;
  cancelButton.disabled = busy;
};

const takeValue = (): string => {
  const value = credentialInput.value;
  credentialInput.value = '';
  return value;
};

const showMessage = (message: string, state = 'neutral'): void => {
  resultBox.hidden = false;
  resultBox.dataset['state'] = state;
  resultBox.replaceChildren(document.createTextNode(message));
};

const showTestResult = (result: ProviderConnectionTestResult): void => {
  resultBox.hidden = false;
  resultBox.dataset['state'] = result.state;
  const heading = document.createElement('strong');
  heading.textContent = result.state.replaceAll('_', ' ');
  const message = document.createElement('span');
  message.textContent = result.message;
  const checks = document.createElement('div');
  checks.className = 'checks';
  for (const check of result.checks) {
    const item = document.createElement('span');
    item.className = 'check';
    item.dataset['status'] = check.status;
    item.textContent = check.lane.replaceAll('_', ' ') + ' · ' + check.status;
    checks.append(item);
  }
  resultBox.replaceChildren(heading, message, checks);
};

const runWithValue = async (
  action: (value: string) => Promise<void>,
): Promise<void> => {
  const value = takeValue();
  if (value.trim() === '') {
    showMessage('Enter the credential first.', 'error');
    credentialInput.focus();
    return;
  }
  setBusy(true);
  try {
    await action(value);
  } catch {
    showMessage('Operation failed safely. The credential was not exposed.', 'error');
  } finally {
    setBusy(false);
  }
};

void window.aiUsageCredential.getContext()
  .then((context) => {
    providerName.textContent = context.providerName;
    credentialLabel.textContent = context.credentialLabel;
    credentialInput.placeholder = context.placeholder;
    credentialHelp.textContent = context.help;
    credentialInput.focus();
  })
  .catch(() => {
    showMessage('The secure credential context could not be loaded.', 'error');
    setBusy(true);
    cancelButton.disabled = false;
  });

testButton.addEventListener('click', () => {
  void runWithValue(async (value) => {
    showTestResult(await window.aiUsageCredential.test(value));
    credentialInput.focus();
  });
});

sessionButton.addEventListener('click', () => {
  void runWithValue(async (value) => {
    await window.aiUsageCredential.useSession(value);
    showMessage('Connected for this session. Nothing was written to disk.', 'connected');
    window.setTimeout(() => void window.aiUsageCredential.close(), 500);
  });
});

saveButton.addEventListener('click', () => {
  void runWithValue(async (value) => {
    await window.aiUsageCredential.saveSecurely(value);
    showMessage('Credential stored in the encrypted local vault.', 'connected');
    window.setTimeout(() => void window.aiUsageCredential.close(), 500);
  });
});

cancelButton.addEventListener('click', () => {
  credentialInput.value = '';
  void window.aiUsageCredential.close();
});

window.addEventListener('beforeunload', () => {
  credentialInput.value = '';
});
