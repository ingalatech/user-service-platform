import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useGetOne } from 'ra-core';
import type { ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router';
import type {
  AccountDetails,
  AdminReaderActivity,
  AdminReaderDetail,
} from './generated/contracts.js';
import {
  adminForceReaderEmailVerification,
  adminSetReaderAccess,
  adminReaderActivity,
  adminRequestReaderMessage,
  adminUserAccountDetails,
  ApiError,
} from './api.js';
import { Show } from './kit/components/admin/show.js';
import { EmailChangeActions } from './email-change-actions.js';
import { DeletionRequestActions } from './deletion-request-actions.js';
import { SocialIdentityActions } from './social-identity-actions.js';
import { ReaderSessions } from './reader-sessions.js';
import { Button, buttonVariants } from './kit/components/ui/button.js';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from './kit/components/ui/card.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './kit/components/ui/tabs.js';

function DetailState({ children }: { children: ReactNode }) {
  return (
    <section className="space-y-4 py-4" aria-labelledby="user-detail-title">
      <h1 id="user-detail-title" className="text-2xl font-bold tracking-tight">
        Detalle de usuario
      </h1>
      {children}
    </section>
  );
}

function listSearch(state: unknown): string {
  if (state === null || typeof state !== 'object' || !('fromList' in state)) return '';
  const value = state.fromList;
  return typeof value === 'string' && value.startsWith('?') && value.length <= 2048 ? value : '';
}

function BackToUsers({ to, fromDeletionInbox }: { to: string; fromDeletionInbox: boolean }) {
  return (
    <Link to={to}>
      {fromDeletionInbox ? 'Volver a solicitudes de eliminación' : 'Volver a la lista'}
    </Link>
  );
}

function readerListPath(search: string): string {
  return `/users${search}`;
}

function deletionInboxPath(search: string): string | null {
  const raw = new URLSearchParams(search).get('returnTo');
  if (raw === null) return null;
  const destination = new URL(raw, 'https://admin.invalid');
  if (destination.origin !== 'https://admin.invalid') return null;
  if (destination.pathname !== '/users/deletion-requests') return null;

  const filters = destination.searchParams;
  const state = filters.get('state') === 'approved' ? 'approved' : 'pending_review';
  const rawOffset = Number(filters.get('offset') ?? 0);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return `/users/deletion-requests?${new URLSearchParams({ state, offset: String(offset) })}`;
}

type UserDetailTab = 'summary' | 'access' | 'sessions' | 'lifecycle' | 'activity';
const userDetailTabs: UserDetailTab[] = ['summary', 'access', 'sessions', 'lifecycle', 'activity'];

function isUserDetailTab(value: string): value is UserDetailTab {
  return userDetailTabs.some((tab) => tab === value);
}

function userDetailTab(value: string | null): UserDetailTab {
  return value !== null && isUserDetailTab(value) ? value : 'summary';
}

function SummaryRow({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
}) {
  return (
    <div className="grid gap-1 border-b py-3 last:border-b-0 sm:grid-cols-[minmax(11rem,1fr)_minmax(0,2fr)] sm:gap-4">
      <dt className="font-medium">{label}</dt>
      <dd className="min-w-0 break-words">
        {value}
        {detail !== undefined ? (
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
        ) : null}
      </dd>
    </div>
  );
}

function accountDetailValue(value: string | null): string {
  return value === null || value.trim().length === 0 ? 'Sin datos' : value;
}

function UserSummary({
  record,
  accountDetails,
  accountDetailsError,
  accountDetailsLoading,
  retryAccountDetails,
  navigationState,
}: {
  record: AdminReaderDetail;
  accountDetails: AccountDetails | undefined;
  accountDetailsError: boolean;
  accountDetailsLoading: boolean;
  retryAccountDetails: () => void;
  navigationState: { fromList: string; fromDeletionInbox: boolean } | undefined;
}) {
  const accessState = record.access.state === 'active' ? 'Activo' : 'Deshabilitado';
  const deletionState =
    record.deletionState === 'pending_review'
      ? 'Pendiente de revisión'
      : record.deletionState === 'approved'
        ? 'Aprobada'
        : 'Sin solicitud activa';
  const fullName = [accountDetails?.firstName, accountDetails?.lastName]
    .filter((part): part is string => part !== null && part !== undefined && part.trim().length > 0)
    .join(' ');

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Estado de la cuenta</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <SummaryRow
              label="Correo electrónico"
              value={record.email}
              detail={record.emailVerified ? 'Correo verificado' : 'Correo sin verificar'}
            />
            <SummaryRow label="Estado de la cuenta" value={accessState} />
            {record.deletionState !== null ? (
              <SummaryRow label="Solicitud de eliminación" value={deletionState} />
            ) : null}
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Datos de cuenta</CardTitle>
          <CardDescription>
            {fullName.length > 0 ? fullName : 'Datos personales opcionales'}
          </CardDescription>
          <CardAction>
            <Link
              className={buttonVariants({ variant: 'outline' })}
              to={`/users/${encodeURIComponent(record.id)}/edit`}
              state={navigationState}
            >
              Editar datos de cuenta
            </Link>
          </CardAction>
        </CardHeader>
        <CardContent>
          {accountDetailsLoading ? (
            <p role="status">Cargando datos de cuenta…</p>
          ) : accountDetailsError ? (
            <div role="alert" className="flex flex-col items-start gap-2">
              <p>No pudimos cargar los datos de cuenta. Tu sesión se conserva.</p>
              <Button variant="outline" onClick={retryAccountDetails}>
                Reintentar datos de cuenta
              </Button>
            </div>
          ) : (
            <dl className="divide-y">
              <SummaryRow
                label="Nombre"
                value={accountDetailValue(accountDetails?.firstName ?? null)}
              />
              <SummaryRow
                label="Apellidos"
                value={accountDetailValue(accountDetails?.lastName ?? null)}
              />
              <SummaryRow
                label="Fecha de nacimiento"
                value={accountDetailValue(accountDetails?.birthDate ?? null)}
              />
              <SummaryRow
                label="Teléfono"
                value={accountDetailValue(accountDetails?.phone ?? null)}
              />
              <SummaryRow
                label="Referencia de imagen"
                value={accountDetailValue(accountDetails?.image ?? null)}
              />
              <SummaryRow
                label="Alta"
                value={new Intl.DateTimeFormat('es').format(new Date(record.summary.createdAt))}
              />
              <SummaryRow label="Rol" value={record.role} />
              <SummaryRow
                label="Identificador"
                value={<span className="text-sm text-muted-foreground">{record.id}</span>}
              />
            </dl>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Activity({ userId }: { userId: string }) {
  const activity = useInfiniteQuery({
    queryKey: ['admin-reader-activity', userId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => adminReaderActivity(userId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
  });
  if (activity.isPending) return <p role="status">Cargando actividad…</p>;
  if (activity.error !== null) {
    return (
      <div role="alert" className="space-y-3">
        <p>No pudimos cargar la actividad. Tu sesión se conserva.</p>
        <Button onClick={() => void activity.refetch()}>Reintentar</Button>
      </div>
    );
  }
  const events = activity.data.pages.flatMap((page) => page.items);
  if (events.length === 0) return <p>No hay actividad de ciclo de vida registrada.</p>;
  return (
    <div className="space-y-4">
      <ol className="space-y-3">
        {events.map((event) => (
          <li key={event.id} className="rounded-md border p-3">
            <strong>{activityEventTitle(event)}</strong>
            {event.type === 'google-identity-linked' ? (
              <p>Proveedor: Google. Modalidad: {googleLinkModeLabel(event.metadata)}.</p>
            ) : null}
            <p className="text-muted-foreground">
              {new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' }).format(
                new Date(event.occurredAt),
              )}
            </p>
          </li>
        ))}
      </ol>
      {activity.hasNextPage ? (
        <Button
          variant="outline"
          disabled={activity.isFetchingNextPage}
          onClick={() => void activity.fetchNextPage()}
        >
          {activity.isFetchingNextPage ? 'Cargando…' : 'Cargar más'}
        </Button>
      ) : null}
    </div>
  );
}

function activityEventTitle(event: AdminReaderActivity['items'][number]): string {
  if (event.type === 'google-identity-linked') return 'Google vinculado';
  if (event.type !== 'social-identity-unlinked') return event.type;

  const provider =
    event.metadata !== null && 'provider' in event.metadata ? event.metadata.provider : undefined;
  if (provider === 'google') return 'Google desvinculado';
  if (provider === 'facebook') return 'Facebook desvinculado';
  return 'Proveedor desvinculado';
}

function googleLinkModeLabel(metadata: AdminReaderActivity['items'][number]['metadata']): string {
  if (metadata === null || !('mode' in metadata)) return 'no especificada';
  switch (metadata.mode) {
    case 'signup':
      return 'alta';
    case 'auto-link':
      return 'vínculo automático';
    case 'explicit':
      return 'confirmación explícita';
  }
}

type ReaderMessageKind = 'email-verification' | 'password-recovery';

function messageWorkflow(record: AdminReaderDetail, kind: ReaderMessageKind) {
  const type =
    kind === 'email-verification' ? 'email-verification-message' : 'password-recovery-message';
  return record.activeWorkflows.find((workflow) => workflow.type === type);
}

function cooldownSeconds(
  record: AdminReaderDetail,
  kind: ReaderMessageKind,
  now = Date.now(),
): number | null {
  const workflow = messageWorkflow(record, kind);
  if (workflow?.cooldownUntil === undefined) return null;
  const remaining = Date.parse(workflow.cooldownUntil) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  return Math.ceil(remaining / 1000);
}

function messageWorkflowState(
  record: AdminReaderDetail,
  kind: ReaderMessageKind,
  now: number,
): string | null {
  const workflow = messageWorkflow(record, kind);
  if (workflow === undefined) return null;
  const remaining = cooldownSeconds(record, kind, now);
  if (workflow.state === 'scheduling-failed') {
    return 'El último envío no se pudo programar. Reintenta con el mismo intento.';
  }
  if (workflow.state === 'pending') {
    return remaining === null
      ? 'La programación está pendiente. Reintenta si persiste.'
      : `La programación está pendiente. Podrás reintentar en ${String(remaining)} s.`;
  }
  return remaining === null
    ? 'Correo programado.'
    : `Correo programado. Podrás reenviar en ${String(remaining)} s.`;
}

function AccessActions({
  record,
  refresh,
  children,
}: {
  record: AdminReaderDetail;
  refresh: () => void;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [emailStatus, setEmailStatus] = useState<string | null>(null);
  const [recoveryStatus, setRecoveryStatus] = useState<string | null>(null);
  const [messageKeys, setMessageKeys] = useState<Partial<Record<ReaderMessageKind, string>>>({});
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  const run = async (
    action: () => Promise<unknown>,
    success: string,
    setStatus: (status: string | null) => void,
    handleError?: (error: unknown) => boolean,
  ) => {
    setBusy(true);
    setStatus(null);
    try {
      await action();
      setStatus(success);
      refresh();
      return true;
    } catch (error) {
      if (handleError?.(error) === true) return false;
      if (error instanceof ApiError && error.status === 429 && error.code === 'cooldown-active') {
        setStatus(
          `Espera ${String(error.retryAfterSeconds ?? 60)} segundos antes de volver a intentarlo.`,
        );
      } else if (
        error instanceof ApiError &&
        error.status === 412 &&
        error.code === 'stale-revision'
      ) {
        setStatus('El usuario cambió. Actualiza la página antes de reintentar.');
      } else if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'invalid-transition'
      ) {
        setStatus('El correo ya está verificado.');
      } else if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'no-usable-login-method'
      ) {
        setStatus('El usuario no tiene un método de acceso con contraseña.');
      } else {
        setStatus('No pudimos completar la acción. Inténtalo de nuevo.');
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  const clearMessageKey = (kind: ReaderMessageKind, key: string) => {
    setMessageKeys((current) => {
      if (current[kind] !== key) return current;
      return { ...current, [kind]: undefined };
    });
  };
  const requestMessage = (kind: ReaderMessageKind, success: string) => {
    const key = messageKeys[kind] ?? crypto.randomUUID();
    const setMessageStatus = kind === 'email-verification' ? setEmailStatus : setRecoveryStatus;
    setMessageKeys((current) => ({ ...current, [kind]: key }));
    setMessageStatus('');
    void run(
      () => adminRequestReaderMessage(record.id, kind, key),
      success,
      setMessageStatus,
      (error) => {
        if (
          error instanceof ApiError &&
          error.status === 503 &&
          error.code === 'delivery-scheduling-failed'
        ) {
          setMessageStatus(
            'No pudimos programar el envío. Reintenta con el mismo intento para evitar un duplicado.',
          );
          return true;
        }
        if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
          setMessageStatus(
            'No recibimos respuesta. Reintenta con el mismo intento para comprobar el resultado.',
          );
          return true;
        }
        clearMessageKey(kind, key);
        return false;
      },
    ).then((succeeded) => {
      if (succeeded) clearMessageKey(kind, key);
    });
  };
  const hasPassword = record.methods.some((method) => method.type === 'password');
  const deletionSuspended = record.deletionState !== null;
  const verificationWorkflow = messageWorkflow(record, 'email-verification');
  const recoveryWorkflow = messageWorkflow(record, 'password-recovery');
  const verificationCooldown = cooldownSeconds(record, 'email-verification', now);
  const recoveryCooldown = cooldownSeconds(record, 'password-recovery', now);
  const verificationLocked =
    verificationWorkflow?.state !== 'scheduling-failed' && verificationCooldown !== null;
  const recoveryLocked =
    recoveryWorkflow?.state !== 'scheduling-failed' && recoveryCooldown !== null;
  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-md border p-4" aria-labelledby="reader-email-title">
        <h3 id="reader-email-title" className="font-semibold">
          Correo y verificación
        </h3>
        <p>
          Correo canónico: <strong className="break-all">{record.email}</strong>
        </p>
        <p>{record.emailVerified ? 'Correo verificado' : 'Correo sin verificar'}</p>
        <div className="flex flex-wrap gap-2">
          {!record.emailVerified ? (
            <Button
              disabled={busy || deletionSuspended}
              onClick={() =>
                void run(
                  () => adminForceReaderEmailVerification(record.id, record.revision),
                  'Correo marcado como verificado.',
                  setEmailStatus,
                )
              }
            >
              Marcar correo como verificado
            </Button>
          ) : null}
          <Button
            variant="outline"
            disabled={busy || deletionSuspended || record.emailVerified || verificationLocked}
            onClick={() => {
              requestMessage('email-verification', 'Correo de verificación programado.');
            }}
          >
            Reenviar verificación
          </Button>
        </div>
        {verificationWorkflow !== undefined ? (
          <p role="status">{messageWorkflowState(record, 'email-verification', now)}</p>
        ) : null}
        {emailStatus !== null && emailStatus.length > 0 ? <p role="status">{emailStatus}</p> : null}
        {deletionSuspended ? (
          <p role="status">
            Las operaciones de correo están bloqueadas durante la suspensión por eliminación.
          </p>
        ) : null}
      </section>
      {children}
      <section className="space-y-3 rounded-md border p-4" aria-labelledby="reader-password-title">
        <h3 id="reader-password-title" className="font-semibold">
          Contraseña y recuperación
        </h3>
        <p>
          {hasPassword
            ? 'Método de acceso con contraseña disponible.'
            : 'No hay método de acceso con contraseña.'}
        </p>
        <Button
          variant="outline"
          disabled={busy || deletionSuspended || !hasPassword || recoveryLocked}
          onClick={() => {
            requestMessage('password-recovery', 'Correo de recuperación programado.');
          }}
        >
          Enviar recuperación
        </Button>
        {recoveryWorkflow !== undefined ? (
          <p role="status">{messageWorkflowState(record, 'password-recovery', now)}</p>
        ) : null}
        {recoveryStatus !== null && recoveryStatus.length > 0 ? (
          <p role="status">{recoveryStatus}</p>
        ) : null}
        {deletionSuspended ? (
          <p role="status">
            La recuperación está bloqueada mientras la solicitud de eliminación esté activa.
          </p>
        ) : null}
      </section>
    </div>
  );
}

function LifecycleAccessActions({
  record,
  refresh,
  status,
  onStatus,
}: {
  record: AdminReaderDetail;
  refresh: () => void;
  status: string | null;
  onStatus: (status: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<'active' | 'disabled' | null>(null);
  const confirmationDialogRef = useRef<HTMLDialogElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const accessTriggerRef = useRef<HTMLButtonElement>(null);
  const accessHeadingRef = useRef<HTMLHeadingElement>(null);
  const deletionSuspended = record.deletionState !== null;
  useEffect(() => {
    if (confirmation !== null && confirmationDialogRef.current?.open !== true) {
      confirmationDialogRef.current?.showModal();
      cancelButtonRef.current?.focus();
    }
  }, [confirmation]);
  const updateAccess = async (state: 'active' | 'disabled') => {
    setBusy(true);
    onStatus(null);
    try {
      await adminSetReaderAccess(record.id, state, record.revision);
      onStatus(state === 'disabled' ? 'Acceso deshabilitado.' : 'Acceso rehabilitado.');
      refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 412 && error.code === 'stale-revision') {
        onStatus('El usuario cambió. Actualiza los datos antes de reintentar.');
      } else if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'active-deletion-request'
      ) {
        onStatus('El acceso no puede cambiar durante una solicitud de eliminación activa.');
      } else {
        onStatus('No pudimos cambiar el acceso. Inténtalo de nuevo.');
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="space-y-3 rounded-md border p-4"
      aria-labelledby="reader-lifecycle-access-title"
    >
      <h3
        id="reader-lifecycle-access-title"
        ref={accessHeadingRef}
        tabIndex={-1}
        className="font-semibold"
      >
        Estado de acceso
      </h3>
      <p>Estado de acceso: {record.access.state === 'active' ? 'Activo' : 'Deshabilitado'}</p>
      <p>
        Acceso efectivo:{' '}
        {record.access.effectiveState === 'active'
          ? 'Permitido'
          : record.access.effectiveState === 'suspended'
            ? 'Suspendido'
            : 'Bloqueado'}
      </p>
      <p className="text-sm text-muted-foreground">
        {deletionSuspended
          ? 'La solicitud de eliminación mantiene el acceso suspendido y gobierna su restauración.'
          : 'Deshabilitar revoca las sesiones activas. Rehabilitar el acceso no restaura esas sesiones.'}
      </p>
      <Button
        ref={accessTriggerRef}
        variant="outline"
        disabled={busy || deletionSuspended}
        onClick={() => {
          setConfirmation(record.access.state === 'active' ? 'disabled' : 'active');
        }}
      >
        {record.access.state === 'active' ? 'Deshabilitar acceso' : 'Rehabilitar acceso'}
      </Button>
      {deletionSuspended ? (
        <p role="status">
          Los cambios de acceso están bloqueados mientras la solicitud esté activa.
        </p>
      ) : null}
      {status !== null ? <p role="status">{status}</p> : null}
      <dialog
        ref={confirmationDialogRef}
        aria-labelledby="reader-access-confirm-title"
        aria-describedby="reader-access-confirm-description"
        onCancel={() => {
          setConfirmation(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return;
          const focusable = confirmationDialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          );
          if (focusable === undefined || focusable.length === 0) return;
          const first = focusable.item(0);
          const last = focusable.item(focusable.length - 1);
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
        onClose={() => {
          setConfirmation(null);
          if (accessTriggerRef.current?.isConnected) {
            accessTriggerRef.current.focus();
          } else {
            accessHeadingRef.current?.focus();
          }
        }}
        className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-md overscroll-contain rounded-md border bg-background p-4 text-foreground shadow-lg backdrop:bg-black/50"
      >
        {confirmation !== null ? (
          <div className="space-y-3">
            <h4 id="reader-access-confirm-title" className="font-semibold">
              Confirmar cambio de acceso
            </h4>
            <p id="reader-access-confirm-description">
              {confirmation === 'disabled'
                ? 'Deshabilitar impedirá el acceso al sitio y revocará las sesiones activas. No crea una solicitud de eliminación.'
                : 'Rehabilitar devolverá el acceso al sitio, pero no restaurará las sesiones ya revocadas.'}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy}
                onClick={() => {
                  const nextState = confirmation;
                  confirmationDialogRef.current?.close();
                  setConfirmation(null);
                  void updateAccess(nextState);
                }}
              >
                {confirmation === 'disabled'
                  ? 'Confirmar deshabilitación'
                  : 'Confirmar rehabilitación'}
              </Button>
              <Button
                ref={cancelButtonRef}
                variant="outline"
                disabled={busy}
                onClick={() => {
                  confirmationDialogRef.current?.close();
                  setConfirmation(null);
                }}
              >
                Cancelar
              </Button>
            </div>
          </div>
        ) : null}
      </dialog>
    </section>
  );
}

export function UsersShow() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const search = listSearch(location.state);
  const locationState: unknown = location.state;
  const fromPreviousDeletionInboxState =
    locationState !== null &&
    typeof locationState === 'object' &&
    Reflect.get(locationState, 'fromDeletionInbox') === true;
  const inboxReturnPath = deletionInboxPath(location.search);
  const fromDeletionInbox = inboxReturnPath !== null || fromPreviousDeletionInboxState;
  const backPath =
    inboxReturnPath ?? (fromDeletionInbox ? '/users/deletion-requests' : readerListPath(search));
  const detailSearch = new URLSearchParams(location.search);
  const selectedTab = userDetailTab(detailSearch.get('tab'));
  const focusDeletionRequest =
    selectedTab === 'lifecycle' && detailSearch.get('focus') === 'deletion-request';
  const navigationState =
    search.length > 0 || fromDeletionInbox ? { fromList: search, fromDeletionInbox } : undefined;
  const validId = id !== undefined && id.length > 0 && id.length <= 128;
  const [activeTab, setActiveTab] = useState<UserDetailTab>(selectedTab);
  const deletionRequestFocus = useRef<HTMLDivElement>(null);
  const appliedFocusLocation = useRef<string | null>(null);
  const [emailChangeTerminalState, setEmailChangeTerminalState] = useState<string | null>(null);
  const [socialIdentityStatus, setSocialIdentityStatus] = useState<string | null>(null);
  const [readerAccessStatus, setReaderAccessStatus] = useState<{
    readerId: string;
    message: string;
  } | null>(null);
  const [readerSessionStatus, setReaderSessionStatus] = useState<{
    readerId: string;
    message: string;
  } | null>(null);
  const query = useGetOne<AdminReaderDetail>(
    'users',
    { id: id ?? '' },
    { enabled: validId, retry: false, staleTime: 0 },
  );
  const accountDetails = useQuery({
    queryKey: ['admin-user-account-details', id],
    queryFn: ({ signal }) => adminUserAccountDetails(id ?? '', signal),
    enabled: validId,
    retry: false,
    staleTime: 0,
  });
  useEffect(() => {
    setActiveTab(selectedTab);
  }, [selectedTab]);
  useEffect(() => {
    const focusLocation = `${location.pathname}${location.search}`;
    if (
      focusDeletionRequest &&
      activeTab === 'lifecycle' &&
      appliedFocusLocation.current !== focusLocation &&
      !query.isPending &&
      !query.isFetching &&
      query.data !== undefined
    ) {
      deletionRequestFocus.current?.focus();
      appliedFocusLocation.current = focusLocation;
    }
  }, [
    activeTab,
    focusDeletionRequest,
    location.pathname,
    location.search,
    query.data,
    query.isFetching,
    query.isPending,
  ]);

  if (!validId) {
    return (
      <DetailState>
        <div role="alert">
          <h2>Solicitud inválida</h2>
          <p>Revisa el identificador del usuario.</p>
        </div>
        <BackToUsers to={backPath} fromDeletionInbox={fromDeletionInbox} />
      </DetailState>
    );
  }

  if (query.isPending || query.isFetching) {
    return (
      <DetailState>
        <p role="status">Cargando usuario…</p>
      </DetailState>
    );
  }

  if (query.error !== null) {
    if (query.error instanceof ApiError && query.error.status === 401) {
      return <Navigate to="/login" replace />;
    }
    if (query.error instanceof ApiError && query.error.status === 403) {
      return (
        <DetailState>
          <div role="alert">
            <h2>Acceso denegado</h2>
            <p>Tu cuenta no tiene permiso para ver este usuario.</p>
          </div>
          <BackToUsers to={backPath} fromDeletionInbox={fromDeletionInbox} />
        </DetailState>
      );
    }
    if (query.error instanceof ApiError && query.error.status === 404) {
      return (
        <DetailState>
          <div role="alert">
            <h2>Usuario no encontrado</h2>
            <p>No existe ningún usuario con este identificador.</p>
          </div>
          <BackToUsers to={backPath} fromDeletionInbox={fromDeletionInbox} />
        </DetailState>
      );
    }
    return (
      <DetailState>
        <div role="alert">
          <h2>No pudimos cargar el usuario</h2>
          <p>Tu sesión se conserva. Inténtalo de nuevo en unos instantes.</p>
          <Button
            onClick={() => {
              void query.refetch();
            }}
          >
            Reintentar
          </Button>
        </div>
        <BackToUsers to={backPath} fromDeletionInbox={fromDeletionInbox} />
      </DetailState>
    );
  }

  return (
    <Show
      title={<span className="text-sm font-medium text-muted-foreground">Detalle de usuario</span>}
      actions={false}
      disableBreadcrumb
      queryOptions={{ enabled: false, initialData: query.data }}
    >
      <div className="flex min-w-0 flex-col gap-6">
        <h2 className="sr-only">Detalle de usuario</h2>
        <header className="min-w-0">
          <h1 className="break-all text-2xl font-semibold tracking-tight sm:text-3xl">
            {query.data.email}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Cuenta de usuario · alta{' '}
            {new Intl.DateTimeFormat('es').format(new Date(query.data.summary.createdAt))}
          </p>
        </header>
        <Tabs
          key={id}
          value={activeTab}
          onValueChange={(value) => {
            if (typeof value === 'string' && isUserDetailTab(value)) {
              const tab = value;
              setActiveTab(tab);
              if (fromDeletionInbox) {
                const nextSearch = new URLSearchParams(location.search);
                nextSearch.set('tab', tab);
                if (tab !== 'lifecycle') nextSearch.delete('focus');
                void navigate(
                  { pathname: location.pathname, search: `?${nextSearch.toString()}` },
                  { replace: true },
                );
              }
            }
          }}
          className="min-w-0 max-w-full overflow-hidden"
        >
          <div className="max-w-full overflow-x-auto">
            <TabsList variant="line" className="justify-start">
              <TabsTrigger value="summary">Resumen</TabsTrigger>
              <TabsTrigger value="access">Acceso</TabsTrigger>
              <TabsTrigger value="sessions">Sesiones</TabsTrigger>
              <TabsTrigger value="lifecycle">Ciclo de vida</TabsTrigger>
              <TabsTrigger value="activity">Actividad</TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="summary" className="space-y-4 pt-4">
            <UserSummary
              record={query.data}
              accountDetails={accountDetails.data}
              accountDetailsError={accountDetails.error !== null}
              accountDetailsLoading={accountDetails.isPending || accountDetails.isFetching}
              retryAccountDetails={() => {
                void accountDetails.refetch();
              }}
              navigationState={navigationState}
            />
          </TabsContent>
          <TabsContent value="access" className="space-y-4 pt-4">
            <AccessActions record={query.data} refresh={() => void query.refetch()}>
              {emailChangeTerminalState !== null ? (
                <p role="status">
                  Estado terminal de la solicitud anterior: {emailChangeTerminalState}.
                </p>
              ) : null}
              <EmailChangeActions
                key={query.data.id}
                record={query.data}
                refresh={() => query.refetch()}
                onTerminalState={setEmailChangeTerminalState}
              />
            </AccessActions>
            {socialIdentityStatus !== null ? (
              <p role="status" className="rounded-md border p-3">
                {socialIdentityStatus}
              </p>
            ) : null}
            <SocialIdentityActions
              record={query.data}
              refresh={() => query.refetch()}
              onNoop={() => {
                setSocialIdentityStatus(
                  'Esta asociación ya no estaba vinculada; no se aplicó ningún cambio.',
                );
              }}
            />
          </TabsContent>
          <TabsContent value="sessions" className="pt-4">
            {readerSessionStatus?.readerId === query.data.id ? (
              <p role="status" className="mb-4">
                {readerSessionStatus.message}
              </p>
            ) : null}
            <ReaderSessions
              key={query.data.id}
              readerId={query.data.id}
              onMutationStatus={(message) => {
                setReaderSessionStatus(
                  message === null ? null : { readerId: query.data.id, message },
                );
              }}
              refreshReader={async () => {
                const refreshed = await query.refetch();
                if (refreshed.isError) throw new Error('Reader detail refresh failed.');
              }}
            />
          </TabsContent>
          <TabsContent value="lifecycle" className="space-y-3 pt-4">
            <LifecycleAccessActions
              record={query.data}
              refresh={() => void query.refetch()}
              status={
                readerAccessStatus?.readerId === query.data.id ? readerAccessStatus.message : null
              }
              onStatus={(message) => {
                setReaderAccessStatus(
                  message === null ? null : { readerId: query.data.id, message },
                );
              }}
            />
            <div
              id="deletion-request-focus"
              ref={deletionRequestFocus}
              tabIndex={-1}
              role="group"
              aria-label="Solicitud de eliminación"
            >
              <DeletionRequestActions
                key={`deletion-${query.data.id}`}
                record={query.data}
                refresh={() => query.refetch()}
                onErased={() => {
                  void queryClient.invalidateQueries({ queryKey: ['users'], refetchType: 'none' });
                  void queryClient.invalidateQueries({
                    queryKey: ['admin-reader-deletion-inbox'],
                    refetchType: 'none',
                  });
                  void navigate(backPath, {
                    replace: true,
                    state: { readerErasureCompleted: true },
                  });
                }}
              />
            </div>
          </TabsContent>
          <TabsContent value="activity" className="pt-4">
            <Activity userId={id} />
          </TabsContent>
        </Tabs>
        <p>
          <BackToUsers to={backPath} fromDeletionInbox={fromDeletionInbox} />
        </p>
      </div>
    </Show>
  );
}
