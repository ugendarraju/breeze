// fork: platform (server-wide) Anthropic API key, set by a platform admin.
// Write-only: the saved key is never sent back, only its last four characters.
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Loader2 } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import '../../lib/i18n';

interface KeyStatus {
  source: 'env' | 'stored' | 'none';
  last4: string | null;
  updatedAt: string | null;
}

export default function PlatformAiKeyCard() {
  const { t } = useTranslation('admin');
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/admin/platform-ai-key');
      if (res.ok) setStatus(((await res.json()) as { data: KeyStatus }).data);
    } catch {
      // The card stays hidden on a load failure; the rest of the page still works.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const friendly = (code: string) => (code === 'MFA_REQUIRED' ? t('admin.aiModels.platformKey.mfaRequired') : undefined);

  const save = async () => {
    if (!value.trim() || busy) return;
    setBusy(true);
    try {
      const next = await runAction<KeyStatus>({
        request: () => fetchWithAuth('/admin/platform-ai-key', { method: 'PUT', body: JSON.stringify({ apiKey: value.trim() }) }),
        parseSuccess: (data) => (data as { data: KeyStatus }).data,
        successMessage: t('admin.aiModels.platformKey.saved'),
        errorFallback: t('admin.aiModels.platformKey.saveFailed'),
        friendly,
      });
      setStatus(next);
      setValue('');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('admin.aiModels.platformKey.saveFailed') });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy || !window.confirm(t('admin.aiModels.platformKey.confirmRemove'))) return;
    setBusy(true);
    try {
      const next = await runAction<KeyStatus>({
        request: () => fetchWithAuth('/admin/platform-ai-key', { method: 'DELETE' }),
        parseSuccess: (data) => (data as { data: KeyStatus }).data,
        successMessage: t('admin.aiModels.platformKey.removed'),
        errorFallback: t('admin.aiModels.platformKey.removeFailed'),
        friendly,
      });
      setStatus(next);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('admin.aiModels.platformKey.removeFailed') });
    } finally {
      setBusy(false);
    }
  };

  if (!status) return null;

  return (
    <section className="rounded-md border bg-card p-4" data-testid="platform-ai-key-card">
      <h2 className="flex items-center gap-2 text-base font-semibold">
        <KeyRound className="h-4 w-4" aria-hidden="true" />
        {t('admin.aiModels.platformKey.title')}
      </h2>
      <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t('admin.aiModels.platformKey.description')}</p>
      <p className="mt-2 text-sm" data-testid="platform-ai-key-status">
        {status.source === 'env'
          ? t('admin.aiModels.platformKey.statusEnv')
          : status.source === 'stored'
            ? t('admin.aiModels.platformKey.statusStored', { last4: status.last4 ?? '' })
            : t('admin.aiModels.platformKey.statusNone')}
      </p>
      {status.source !== 'env' && (
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="flex min-w-[18rem] flex-1 flex-col gap-1 text-sm">
            <span>{t('admin.aiModels.platformKey.label')}</span>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              data-testid="platform-ai-key-input"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={t('admin.aiModels.platformKey.placeholder')}
              className="rounded-md border bg-background px-3 py-2 font-mono text-sm"
            />
          </label>
          <button
            type="submit"
            data-testid="platform-ai-key-save"
            disabled={busy || !value.trim()}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {status.source === 'stored' ? t('admin.aiModels.platformKey.replace') : t('admin.aiModels.platformKey.save')}
          </button>
          {status.source === 'stored' && (
            <button
              type="button"
              data-testid="platform-ai-key-remove"
              disabled={busy}
              onClick={() => void remove()}
              className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
            >
              {t('admin.aiModels.platformKey.remove')}
            </button>
          )}
        </form>
      )}
    </section>
  );
}
