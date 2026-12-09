import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AdminPasswordPolicyEditRequestSchema,
  type AdminPasswordPolicyEditRequest,
  type AdminPasswordPolicyFieldErrors,
  type AdminPasswordPolicyResetPreview,
} from './generated/contracts.js';
import {
  ApiError,
  adminEffectivePasswordPolicy,
  adminPasswordPolicyHistory,
  adminPasswordPolicyResetPreview,
  resetAdminPasswordPolicy,
  saveAdminPasswordPolicy,
} from './api.js';
import { Alert, AlertDescription, AlertTitle } from './kit/components/ui/alert.js';
import { Button } from './kit/components/ui/button.js';
import { Card, CardContent, CardHeader, CardTitle } from './kit/components/ui/card.js';
import { Input } from './kit/components/ui/input.js';
import { Label } from './kit/components/ui/label.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './kit/components/ui/dialog.js';

const fields = [
  { key: 'minLength', label: 'Longitud mínima', group: 'length' },
  { key: 'maxLength', label: 'Longitud máxima', group: 'length' },
  { key: 'minUppercase', label: 'Mayúsculas mínimas', group: 'composition' },
  { key: 'minLowercase', label: 'Minúsculas mínimas', group: 'composition' },
  { key: 'minDigits', label: 'Dígitos mínimos', group: 'composition' },
  { key: 'minSymbols', label: 'Símbolos mínimos', group: 'composition' },
] as const satisfies readonly {
  key: keyof AdminPasswordPolicyEditRequest;
  label: string;
  group: 'length' | 'composition';
}[];

function samePolicy(
  left: AdminPasswordPolicyEditRequest,
  right: AdminPasswordPolicyEditRequest,
): boolean {
  return fields.every(({ key }) => left[key] === right[key]);
}

function policyErrors(policy: AdminPasswordPolicyEditRequest): AdminPasswordPolicyFieldErrors {
  const parsed = AdminPasswordPolicyEditRequestSchema.safeParse(policy);
  if (parsed.success) return {};
  const errors: Partial<Record<keyof AdminPasswordPolicyEditRequest, string>> = {};
  for (const issue of parsed.error.issues) {
    const field = fields.find(({ key }) => key === issue.path[0]);
    if (field !== undefined && errors[field.key] === undefined) errors[field.key] = issue.message;
  }
  return errors;
}

function PolicyValues({ policy }: { readonly policy: AdminPasswordPolicyEditRequest }) {
  return (
    <dl className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
      {fields.map(({ key, label }) => (
        <div key={key} className="flex items-baseline justify-between gap-4 border-b pb-2">
          <dt className="text-sm text-muted-foreground">{label}</dt>
          <dd className="font-medium tabular-nums">{policy[key]}</dd>
        </div>
      ))}
    </dl>
  );
}

function EditorField({
  field,
  value,
  error,
  onChange,
  disabled,
}: {
  readonly field: (typeof fields)[number];
  readonly value: number;
  readonly error: string | undefined;
  readonly onChange: (value: number) => void;
  readonly disabled: boolean;
}) {
  const errorId = `password-policy-${field.key}-error`;
  return (
    <div className="space-y-2">
      <Label htmlFor={`password-policy-${field.key}`}>{field.label}</Label>
      <Input
        id={`password-policy-${field.key}`}
        type="number"
        min={field.group === 'length' ? 8 : 0}
        max={128}
        step={1}
        value={value}
        disabled={disabled}
        aria-invalid={error !== undefined}
        aria-describedby={error === undefined ? undefined : errorId}
        onChange={(event) => {
          onChange(Number(event.currentTarget.value));
        }}
      />
      {error !== undefined && (
        <p id={errorId} className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function PasswordPolicySettings() {
  const [activePanel, setActivePanel] = useState<'read' | 'edit' | 'history'>('read');
  const query = useQuery({
    queryKey: ['admin', 'settings', 'password-policy'],
    queryFn: ({ signal }) => adminEffectivePasswordPolicy(signal),
    retry: false,
  });
  const historyQuery = useQuery({
    queryKey: ['admin', 'settings', 'password-policy-history'],
    queryFn: ({ signal }) => adminPasswordPolicyHistory(signal),
    enabled: false,
    retry: false,
  });
  const [draft, setDraft] = useState<AdminPasswordPolicyEditRequest | null>(null);
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  const [serverErrors, setServerErrors] = useState<AdminPasswordPolicyFieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetPreview, setResetPreview] = useState<
    (AdminPasswordPolicyResetPreview & { readonly etag: string }) | null
  >(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetNotice, setResetNotice] = useState<string | null>(null);

  useEffect(() => {
    if (query.data !== undefined && draft === null) {
      setDraft({ ...query.data.policy });
      setBaseRevision(query.data.revision);
    }
  }, [query.data, draft]);

  const dirty = draft !== null && query.data !== undefined && !samePolicy(draft, query.data.policy);
  const clientErrors = draft === null ? {} : policyErrors(draft);
  const errors = { ...clientErrors, ...serverErrors };
  const hasErrors = Object.keys(errors).length > 0;

  const setField = (key: keyof AdminPasswordPolicyEditRequest, value: number) => {
    setDraft((current) => (current === null ? current : { ...current, [key]: value }));
    setServerErrors({});
    setSaveMessage(null);
  };

  const save = async () => {
    if (draft === null || baseRevision === null || !dirty || hasErrors || saving) return;
    setSaving(true);
    setServerErrors({});
    setSaveMessage(null);
    try {
      const saved = await saveAdminPasswordPolicy(draft, baseRevision);
      setDraft({ ...saved.policy });
      setBaseRevision(saved.revision);
      setConflict(false);
      setSaveMessage(saved.changed ? 'Cambios guardados.' : 'La política ya tenía esos valores.');
      await query.refetch();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'stale-revision') {
        setConflict(true);
        await query.refetch();
      } else if (error instanceof ApiError && error.fieldErrors !== undefined) {
        setServerErrors(error.fieldErrors);
      } else {
        setSaveMessage('No pudimos guardar los cambios. Inténtalo de nuevo.');
      }
    } finally {
      setSaving(false);
    }
  };

  const openResetConfirmation = async () => {
    setResetLoading(true);
    setResetPreview(null);
    setResetError(null);
    setResetNotice(null);
    try {
      setResetPreview(await adminPasswordPolicyResetPreview());
      setResetOpen(true);
    } catch {
      setResetNotice(
        'No pudimos verificar las reglas del despliegue. Recarga la política e inténtalo de nuevo.',
      );
    } finally {
      setResetLoading(false);
    }
  };

  const reset = async () => {
    if (resetPreview === null || resetting) return;
    setResetting(true);
    setResetError(null);
    try {
      const result = await resetAdminPasswordPolicy(resetPreview.etag);
      setDraft({ ...result.policy });
      setBaseRevision(result.revision);
      setConflict(false);
      setResetOpen(false);
      setResetPreview(null);
      setResetNotice('La política volvió a los valores del despliegue.');
      await query.refetch();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'stale-revision') {
        setResetOpen(false);
        setResetPreview(null);
        setResetNotice(
          'La política o los valores del despliegue cambiaron. La versión vigente se recargó; vuelve a revisar y confirmar el restablecimiento.',
        );
        await query.refetch();
      } else {
        setResetError('No pudimos restablecer la política. No se aplicaron cambios.');
      }
    } finally {
      setResetting(false);
    }
  };

  const fieldEditor = (group: 'length' | 'composition') =>
    fields
      .filter((field) => field.group === group)
      .map((field) => (
        <EditorField
          key={field.key}
          field={field}
          value={draft?.[field.key] ?? 0}
          error={errors[field.key]}
          disabled={saving}
          onChange={(value) => {
            setField(field.key, value);
          }}
        />
      ));

  return (
    <main
      className="w-full min-w-0 max-w-4xl space-y-6 overflow-x-clip py-4 sm:py-6"
      aria-labelledby="password-policy-title"
    >
      <header>
        <p className="text-sm text-muted-foreground">Configuración</p>
        <h1 id="password-policy-title" className="text-2xl font-semibold">
          Política de contraseñas
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Estas reglas editables se aplican sólo a las cuentas Reader al crear o reemplazar
          contraseñas. Las cuentas Administrator tienen reglas fijas independientes. Ninguna regla
          se vuelve a comprobar al iniciar sesión.
        </p>
      </header>

      {query.isPending && <p role="status">Cargando política…</p>}
      {query.isError && (
        <Alert role="alert" variant="destructive">
          <AlertTitle>No pudimos consultar la política</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>No se muestra una política alternativa. Vuelve a intentarlo.</span>
            <Button type="button" variant="outline" onClick={() => void query.refetch()}>
              Reintentar
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {query.data !== undefined && !query.isError && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Reglas vigentes para Reader</CardTitle>
              <p className="text-sm text-muted-foreground">
                Origen:{' '}
                {query.data.source === 'database'
                  ? 'Política guardada en D1'
                  : 'Configuración del despliegue'}
              </p>
            </CardHeader>
            <CardContent>
              <PolicyValues policy={query.data.policy} />
            </CardContent>
          </Card>

          <div className="flex flex-wrap gap-2" aria-label="Acciones de política de contraseñas">
            <Button
              type="button"
              variant={activePanel === 'edit' ? 'default' : 'outline'}
              aria-pressed={activePanel === 'edit'}
              onClick={() => {
                setActivePanel((current) => (current === 'edit' ? 'read' : 'edit'));
              }}
            >
              Editar reglas Reader
            </Button>
            <Button
              type="button"
              variant={activePanel === 'history' ? 'default' : 'outline'}
              aria-pressed={activePanel === 'history'}
              onClick={() => {
                if (activePanel === 'history') {
                  setActivePanel('read');
                  return;
                }
                setActivePanel('history');
                void historyQuery.refetch();
              }}
            >
              Ver historial
            </Button>
          </div>

          {activePanel === 'edit' && conflict && (
            <Alert role="alert" variant="destructive">
              <AlertTitle>La política cambió mientras la editabas</AlertTitle>
              <AlertDescription className="space-y-4">
                <p>Tu borrador se conserva. Compáralo con la versión vigente antes de continuar.</p>
                <div>
                  <p className="mb-2 font-medium">Versión vigente</p>
                  <PolicyValues policy={query.data.policy} />
                  <p className="mt-2 text-sm">Revisión {query.data.revision}</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setBaseRevision(query.data.revision);
                    setConflict(false);
                  }}
                >
                  Usar versión vigente como base
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {resetNotice !== null && (
            <Alert role="status">
              <AlertTitle>Política de contraseñas</AlertTitle>
              <AlertDescription>{resetNotice}</AlertDescription>
            </Alert>
          )}

          {activePanel === 'edit' ? (
            <Card>
              <CardHeader>
                <CardTitle>Editar política</CardTitle>
                <p className="text-sm text-muted-foreground">
                  La política guardada se aplicará desde la siguiente solicitud de creación o cambio
                  de contraseña.
                </p>
              </CardHeader>
              <CardContent className="space-y-6">
                {draft !== null && (
                  <>
                    <section aria-labelledby="password-policy-length-title" className="space-y-4">
                      <h2 id="password-policy-length-title" className="text-lg font-medium">
                        Longitud
                      </h2>
                      <div className="grid gap-4 sm:grid-cols-2">{fieldEditor('length')}</div>
                    </section>
                    <section
                      aria-labelledby="password-policy-composition-title"
                      className="space-y-4"
                    >
                      <h2 id="password-policy-composition-title" className="text-lg font-medium">
                        Composición
                      </h2>
                      <div className="grid gap-4 sm:grid-cols-2">{fieldEditor('composition')}</div>
                    </section>
                    {saveMessage !== null && <p role="status">{saveMessage}</p>}
                    <Button
                      type="button"
                      onClick={() => void save()}
                      disabled={!dirty || hasErrors || saving || baseRevision === null}
                    >
                      {saving ? 'Guardando…' : 'Guardar cambios'}
                    </Button>
                    {query.data.source === 'database' && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={saving || resetting || resetLoading}
                        onClick={() => void openResetConfirmation()}
                      >
                        {resetLoading
                          ? 'Consultando valores del despliegue…'
                          : 'Volver a los valores del despliegue'}
                      </Button>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          ) : null}

          {activePanel === 'history' ? (
            <Card>
              <CardHeader>
                <CardTitle>Historial</CardTitle>
                <p className="text-sm text-muted-foreground">
                  Sólo lectura: quién cambió las reglas y cuándo.
                </p>
              </CardHeader>
              <CardContent className="space-y-4">
                {(historyQuery.isPending || historyQuery.isFetching) && (
                  <p role="status">Cargando historial…</p>
                )}
                {historyQuery.isError && (
                  <Alert role="alert" variant="destructive">
                    <AlertTitle>No pudimos consultar el historial</AlertTitle>
                    <AlertDescription>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void historyQuery.refetch()}
                      >
                        Reintentar historial
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}
                {!historyQuery.isFetching && historyQuery.data?.items.length === 0 && (
                  <p>Aún no hay cambios guardados.</p>
                )}
                {!historyQuery.isFetching &&
                  historyQuery.data?.items.map((entry, index) => (
                    <article
                      key={`${entry.revision.toString()}-${entry.changedAt}-${index.toString()}`}
                      className="rounded-md border p-4"
                    >
                      <h3 className="font-medium">{entry.actor.name}</h3>
                      <p className="text-sm text-muted-foreground">
                        {entry.actor.email} · {new Date(entry.changedAt).toLocaleString()}
                      </p>
                      <div className="mt-4 grid gap-4 md:grid-cols-2">
                        <section>
                          <h4 className="mb-2 text-sm font-medium">Reglas anteriores</h4>
                          <PolicyValues policy={entry.previousPolicy} />
                        </section>
                        <section>
                          <h4 className="mb-2 text-sm font-medium">Reglas nuevas</h4>
                          <PolicyValues policy={entry.policy} />
                        </section>
                      </div>
                    </article>
                  ))}
              </CardContent>
            </Card>
          ) : null}
        </>
      )}
      <Dialog
        open={resetOpen}
        onOpenChange={(open) => {
          if (resetting) return;
          setResetOpen(open);
          if (!open) {
            setResetPreview(null);
            setResetError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Volver a los valores del despliegue</DialogTitle>
            <DialogDescription>
              Al confirmar, se quitará la política guardada y se activarán exactamente estas reglas:
            </DialogDescription>
          </DialogHeader>
          {resetLoading && <p role="status">Consultando valores del despliegue…</p>}
          {resetPreview !== null && <PolicyValues policy={resetPreview.deploymentPolicy} />}
          {resetError !== null && (
            <Alert role="alert" variant="destructive">
              <AlertTitle>No se pudo completar el restablecimiento</AlertTitle>
              <AlertDescription>{resetError}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={resetting}
              onClick={() => {
                setResetOpen(false);
              }}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={resetPreview === null || resetLoading || resetting}
              onClick={() => void reset()}
            >
              {resetting ? 'Restableciendo…' : 'Confirmar restablecimiento'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}
