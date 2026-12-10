/**
 * AccountModelMappingsEditor — the per-account MODEL MAPPING override
 * (account-pool model routing).
 *
 * Rows are `{ source, target }`: `source` matches the client's REQUESTED model
 * (exact id → `*`-pattern like `claude-sonnet-*` → bare `*` catch-all) and
 * `target` is the model THIS account sends. An account with no rows (or no
 * matching row) keeps the account pool's own mapping config — this editor only
 * overrides it for requests the account actually serves.
 *
 * Secret-free (model ids/patterns only). Mirrors the gateway mapping editor's
 * semantics; a half-filled row is never silently dropped (save is blocked).
 */

import { Plus, Save, X } from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useTranslation } from '@/shared/state/LocaleContext';
import type { AccountModelMappingView } from '@/daemon/types';

interface MappingRow {
  key: number;
  source: string;
  target: string;
}

interface AccountModelMappingsEditorProps {
  value?: AccountModelMappingView[];
  busy?: boolean;
  onSave: (value: AccountModelMappingView[] | undefined) => void;
  onClear: () => void;
}

let nextRowKey = 1;

function toDraft(value: AccountModelMappingView[] | undefined): MappingRow[] {
  return (value ?? []).map((row) => ({ key: nextRowKey++, source: row.source, target: row.target }));
}

export function AccountModelMappingsEditor({
  value,
  busy = false,
  onSave,
  onClear,
}: AccountModelMappingsEditorProps) {
  const t = useTranslation();
  const [rows, setRows] = useState<MappingRow[]>(() => toDraft(value));

  useEffect(() => {
    setRows(toDraft(value));
  }, [value]);

  const incomplete = rows.some(
    (row) => (row.source.trim() === '') !== (row.target.trim() === ''),
  );
  const serialized = useMemo(
    () =>
      JSON.stringify(
        rows
          .filter((row) => row.source.trim() !== '' && row.target.trim() !== '')
          .map((row) => ({ source: row.source.trim(), target: row.target.trim() })),
      ),
    [rows],
  );
  const dirty = serialized !== JSON.stringify((value ?? []).map((row) => ({ source: row.source, target: row.target })));

  const patchRow = (key: number, patch: Partial<Pick<MappingRow, 'source' | 'target'>>) => {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    setRows((prev) => [...prev, { key: nextRowKey++, source: '', target: '' }]);
  };

  const removeRow = (key: number) => {
    setRows((prev) => prev.filter((row) => row.key !== key));
  };

  const save = () => {
    const payload = rows
      .filter((row) => row.source.trim() !== '' && row.target.trim() !== '')
      .map((row) => ({ source: row.source.trim(), target: row.target.trim() }));
    onSave(payload.length > 0 ? payload : undefined);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={addRow}>
          <Plus className="mr-1 h-3.5 w-3.5" />
          {t('accounts.detail.modelMappingsAdd')}
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
          {t('accounts.detail.modelMappingsEmpty')}
        </p>
      ) : (
        <div className="overflow-hidden rounded-md border border-border/60">
          <div className="divide-y divide-border/40">
            <div className="flex items-center gap-2 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              <span className="flex-1">{t('accounts.detail.modelMappingsSource')}</span>
              <span className="w-4" />
              <span className="flex-1">{t('accounts.detail.modelMappingsTarget')}</span>
              <span className="w-6" />
            </div>
            {rows.map((row) => (
              <div key={row.key} className="flex items-center gap-2 px-3 py-2">
                <Input
                  density="compact"
                  className="h-7 flex-1 font-mono text-xs"
                  value={row.source}
                  placeholder="claude-sonnet-*"
                  onChange={(event) => patchRow(row.key, { source: event.target.value })}
                  disabled={busy}
                  spellCheck={false}
                />
                <span className="w-4 text-center text-xs text-muted-foreground">→</span>
                <Input
                  density="compact"
                  className="h-7 flex-1 font-mono text-xs"
                  value={row.target}
                  placeholder="glm-5.4"
                  onChange={(event) => patchRow(row.key, { target: event.target.value })}
                  disabled={busy}
                  spellCheck={false}
                />
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6 text-destructive hover:text-destructive"
                  disabled={busy}
                  onClick={() => removeRow(row.key)}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('accounts.detail.modelMappingsHint')}</p>

      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy || !dirty || incomplete} onClick={save}>
          <Save className="mr-1 h-3.5 w-3.5" />
          {t('common.save')}
        </Button>
        {value && value.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setRows([]);
              onClear();
            }}
          >
            <X className="mr-1 h-3.5 w-3.5" />
            {t('accounts.detail.modelMappingsClear')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
