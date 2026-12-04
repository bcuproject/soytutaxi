// Driver app (installable web app). Spanish-first, built for a phone in a dashboard mount.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { routeLabel } from "@shared/domain/route.ts";
// The map engine is big: load it only when the driver screen shows.
const TripMap = lazy(() => import("../components/TripMap").then((m) => ({ default: m.TripMap })));
const WorkMap = lazy(() => import("../components/WorkMap").then((m) => ({ default: m.WorkMap })));
import type { TripStage } from "@shared/domain/types.ts";
import { Badge, Button, Field, Input, Logo } from "../components/ui";
import { Radio } from "../components/Radio";
import { FlightsPanel } from "../components/FlightsPanel";

import { backend, CommandError, type DriverArrival, type DriverJob, type DriverMe, type DriverOffer, type DriverPrivate, type DriverStatement, type JobBoard, type StaffSession, type Timetable } from "../lib/backend";
import { TimetableEditor } from "../components/TimetableEditor";
import { DriverPrivateForm } from "../components/DriverPrivateForm";
import { inNativeApp, onNativeLocation, postNative } from "../lib/native";
import { StaffLangSwitch } from "../lib/staffLang";
import { cx, fmtDateShort, fmtLocalDate, fmtTime, formatMoney } from "../lib/format";

const SEND_EVERY_MS = 15_000;
const NEXT: Partial<Record<TripStage, { stage: TripStage; label: string }>> = {
  scheduled: { stage: "en_route", label: "Salgo para buscar" },
  en_route: { stage: "at_pickup", label: "Llegué al punto" },
  at_pickup: { stage: "onboard", label: "Pasajero a bordo" },
  onboard: { stage: "complete", label: "Viaje terminado" },
};
const STAGE_ES: Record<TripStage, string> = {
  scheduled: "Programado", en_route: "En camino", at_pickup: "En el punto", onboard: "Con pasajero", complete: "Finalizado", no_show: "No se presentó",
};
const ERR: Record<string, string> = {
  stale_version: "El trabajo cambió. Actualizamos los datos.", job_released: "Este trabajo ya no es tuyo.",
  off_shift: "Iniciá el turno primero.", schedule_conflict: "Ya tenés otro viaje en ese horario.",
  documents_missing: "Te falta cargar documentación (licencia, seguro, VTV o habilitación). Hablá con despacho.",
  documents_expired: "Tu documentación estará vencida en la fecha del viaje. Renovala y avisá a despacho.",
  outside_working_hours: "Ese viaje está fuera de tu horario.", vehicle_too_small: "Tu vehículo no alcanza para ese viaje.",
  not_a_driver: "Tu usuario no está vinculado a un chofer aprobado. Avisá a despacho.",
  invalid_transition: "Ese paso no corresponde ahora.", live_only: "La app de choferes funciona solo en modo en vivo.",
  claim_limit_reached: "Ya tenés el máximo de viajes de la bolsa para ese día.",
  release_window_closed: "Faltan menos de 24 h: pedile a despacho que lo reasigne.", job_in_progress: "El viaje ya empezó.",
  no_vehicle_allocated: "No tenés vehículo asignado para ese horario.",
};
const errMsg = (e: unknown) => (e instanceof CommandError ? ERR[e.code] ?? e.message : navigator.onLine ? "Error inesperado." : "Sin conexión. Reintentá cuando vuelva la señal.");

function Login({ onDone, onSignup }: { onDone: (s: StaffSession) => void; onSignup: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    try { onDone(await backend.signIn(email, password)); } catch (x) { setErr((x as Error).message); }
  }
  return (
    <div className="mx-auto max-w-sm px-5 py-16">
      <div className="flex items-center justify-between"><Logo /><StaffLangSwitch /></div>
      <h1 className="mt-6 text-2xl font-semibold">App de choferes</h1>
      {backend.mode === "demo" ? (
        <p className="mt-3 text-sm text-ink-200">La app de choferes necesita el modo en vivo (Supabase). En la demo podés ver el mapa en Despacho → Mapa.</p>
      ) : (
        <form onSubmit={submit} className="mt-6 grid gap-4">
          <Field label="Email"><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" /></Field>
          <Field label="Contraseña"><Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></Field>
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
          <Button type="submit">Ingresar</Button>
        </form>
      )}
      {backend.mode !== "demo" && (
        <button onClick={onSignup} className="mt-6 w-full rounded-2xl border border-ink-700 p-4 text-left text-sm hover:bg-ink-900" data-testid="want-to-drive">
          <b className="text-white">¿Querés manejar con nosotros?</b><br />
          <span className="text-ink-200">Anotate como chofer: te avisamos por WhatsApp cuando revisemos tu solicitud.</span>
        </button>
      )}
      {!inNativeApp() && (
        <a href={DRIVER_APK_URL} className="mt-8 flex items-center gap-3 rounded-2xl border border-cab-500/40 bg-cab-500/10 p-4 text-sm hover:bg-cab-500/20" data-testid="download-apk">
          <span className="text-2xl" aria-hidden>📲</span>
          <span><b className="text-white">Descargá la app para Android</b><br />
            <span className="text-ink-200">Te avisa de viajes nuevos y comparte tu ubicación aunque la pantalla esté apagada.</span></span>
        </a>
      )}
    </div>
  );
}

/** Always the newest build (GitHub release "latest"). */
export const DRIVER_APK_URL = "https://github.com/bcuproject/soytutaxi/releases/latest/download/soytutaxi-chofer.apk";

const loadPrivate = () => backend.driverPrivate();
const loadTimetable = () => backend.timetable();
const saveTimetable = (t: Timetable) => backend.saveTimetable(t);
const savePrivate = (p: DriverPrivate) => backend.saveDriverPrivate(p);

export default function DriverApp() {
  const [session, setSession] = useState<StaffSession | null | undefined>(undefined);
  useEffect(() => { backend.staffSession().then(setSession); }, []);
  // Bigger text for the whole driver screen (see html.driver-big in index.css).
  useEffect(() => {
    document.documentElement.classList.add("driver-big");
    return () => document.documentElement.classList.remove("driver-big");
  }, []);
  useEffect(() => {
    const link = document.createElement("link");
    link.rel = "manifest"; link.href = `${import.meta.env.BASE_URL}manifest.webmanifest`;
    document.head.appendChild(link);
    return () => link.remove();
  }, []);
  const [invite, setInvite] = useState(() => new URLSearchParams(window.location.search).get("invite"));
  const [signup, setSignup] = useState(false);
  const clearInvite = () => { setInvite(null); window.history.replaceState(null, "", window.location.pathname); };
  if (invite) return <InviteClaim token={invite} onDone={(sess) => { clearInvite(); setSession(sess); }} onCancel={clearInvite} />;
  if (session === undefined) return null;
  if (!session && signup) return <Signup onDone={(sess) => { setSignup(false); setSession(sess); }} onCancel={() => setSignup(false)} />;
  if (!session) return <Login onDone={setSession} onSignup={() => setSignup(true)} />;
  return <Driver onSignOut={async () => { await backend.signOut(); setSession(null); }} />;
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(i); }, [ms]);
  return now;
}

function Driver({ onSignOut }: { onSignOut: () => void }) {
  const [me, setMe] = useState<DriverMe | null>(null);
  const [offers, setOffers] = useState<DriverOffer[]>([]);
  const [jobs, setJobs] = useState<DriverJob[]>([]);
  const [arrivals, setArrivals] = useState<Record<string, DriverArrival>>({});
  const [tab, setTab] = useState<"jobs" | "board" | "offers" | "flights" | "radio" | "hours" | "earnings">("jobs");
  const [picked, setPicked] = useState<string | null>(null);
  const [jobBoard, setJobBoard] = useState<JobBoard | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [application, setApplication] = useState<Awaited<ReturnType<typeof backend.driverApplication>>>(null);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const [syncedAt, setSyncedAt] = useState<Date | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [busy, setBusy] = useState(false);
  const now = useNow();

  const refresh = useCallback(async () => {
    try {
      const [m, o, j, bd] = await Promise.all([backend.driverMe(), backend.driverOffers(), backend.driverJobs(), backend.jobBoard()]);
      setMe(m); setOffers(o); setJobs(j); setJobBoard(bd); setSyncedAt(new Date()); setFatal(null); setApplication(null);
      backend.driverArrivals().then(setArrivals).catch(() => {});
    } catch (e) {
      if (e instanceof CommandError && e.code === "not_a_driver") {
        const a = await backend.driverApplication().catch(() => null);
        if (a && a.status !== "approved") { setApplication(a); return; }
      }
      if (e instanceof CommandError && (e.code === "not_a_driver" || e.code === "live_only")) setFatal(errMsg(e));
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const unsub = backend.subscribe((t) => { if (t !== "driver_locations") refresh(); });
    const i = setInterval(refresh, 20_000);
    const on = () => { setOnline(true); refresh(); }, off = () => setOnline(false);
    window.addEventListener("online", on); window.addEventListener("offline", off);
    return () => { unsub(); clearInterval(i); window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, [refresh]);
  useEffect(() => { if (offers.length) setTab((t) => (t === "jobs" && !jobs.some(active) ? "offers" : t)); }, [offers.length, jobs]);

  const say = (ok: boolean, text: string) => { setToast({ ok, text }); setTimeout(() => setToast(null), 4000); };
  async function act(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    try { await fn(); if (ok) say(true, ok); }
    catch (e) { say(false, errMsg(e)); }
    finally { setBusy(false); refresh(); }
  }

  useNativeSession();
  const gps = useLocationSharing(!!me?.onShift);

  if (application) return <Application a={application} onRefresh={refresh} onSignOut={onSignOut} />;
  if (fatal) return <div className="mx-auto max-w-sm px-5 py-16"><Logo /><p className="mt-6 text-ink-200">{fatal}</p><Button variant="ghost" className="mt-4" onClick={onSignOut}>Salir</Button></div>;
  if (!me) return <div className="py-24 text-center text-ink-300">Cargando…</div>;

  const current = jobs.find(active);
  const money = (minor: number, cur: string) => formatMoney(minor, cur, "es-AR").replace(/,00$/, "");
  const workPins = [
    ...offers.map((o) => ({ id: `offer-${o.id}`, kind: "offer" as const, pickup: o.direction === "from_airport" ? o.airport : o.zone ?? (o.direction === "city" ? "🏙️" : ""),
      time: fmtTime(o.pickupAt), price: money(o.earningsMinor, o.currency).replace(/^[A-Z]{3}\s?/, "$") })),
    ...(jobBoard?.jobs ?? []).map((b) => ({ id: `board-${b.bookingId}`, kind: "board" as const, pickup: b.direction === "from_airport" ? b.airport : b.zone ?? (b.direction === "city" ? "🏙️" : ""),
      time: fmtTime(b.pickupAt), price: money(b.earningsMinor, b.currency).replace(/^[A-Z]{3}\s?/, "$") })),
  ].filter((p) => p.pickup);
  const pickWork = (id: string) => {
    setPicked(id);
    setTab(id.startsWith("offer-") ? "offers" : "board");
    setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "center" }), 80);
  };
  const workMap = workPins.length > 0 && (
    <Suspense fallback={<div className="mb-4 h-[300px] rounded-2xl border border-ink-800 bg-ink-900" />}>
      <WorkMap me={gps.pos} pins={workPins} selected={picked} onSelect={pickWork} />
    </Suspense>
  );
  const upcoming = jobs.filter((j) => active(j) && j !== current);
  const done = jobs.filter((j) => !active(j));

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col">
      <header className="sticky top-0 z-20 border-b border-ink-800 bg-ink-950/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-lg font-bold leading-tight">{me.fullName}</div>
            <div className="truncate text-sm text-ink-200">{me.vehicle ? `${me.vehicle.plate} · ${me.vehicle.description}` : "Sin vehículo asignado"}</div>
          </div>
          <StaffLangSwitch />
          <button onClick={() => act(() => backend.setShift(!me.onShift), me.onShift ? "Turno terminado." : "Turno iniciado. Compartiendo ubicación.")}
            disabled={busy} data-testid="shift-toggle"
            className={cx("rounded-full px-4 py-2.5 text-sm font-extrabold", me.onShift ? "bg-emerald-500 text-ink-950" : "bg-ink-700 text-white")}>
            {me.onShift ? "● En turno" : "Fuera de turno"}
          </button>
        </div>
        <div className="mt-2 flex items-center gap-2 text-xs">
          {!online ? <Badge tone="warn">Sin conexión · datos de {syncedAt ? fmtTime(syncedAt.toISOString()) : "—"}</Badge>
            : <span className="text-ink-300">Actualizado {syncedAt ? fmtTime(syncedAt.toISOString()) : "—"}</span>}
          {me.onShift && <span className={cx("ml-auto", gps.error ? "text-red-300" : "text-ink-300")}>
            {gps.error ?? (gps.sentAt ? `📍 ubicación enviada ${fmtTime(gps.sentAt)}${gps.accuracy ? ` (±${Math.round(gps.accuracy)} m)` : ""}` : "📍 buscando GPS…")}
          </span>}
        </div>
      </header>

      <main className="flex-1 px-4 pb-28 pt-4">
        {tab === "jobs" && (
          <>
            <Suspense fallback={<div className="mb-3 h-[260px] rounded-2xl border border-ink-800 bg-ink-900" />}><TripMap me={gps.pos} job={current ?? null} /></Suspense>
            {current ? <JobCard job={current} now={now} busy={busy} act={act} arrival={arrivals[current.assignmentId]} primary /> : (
              <p className="rounded-2xl border border-ink-800 p-6 text-center text-ink-300">
                {me.onShift ? "Sin viajes en curso. Las ofertas aparecen en la pestaña Ofertas." : "Iniciá el turno para recibir ofertas."}
              </p>
            )}
            {upcoming.length > 0 && <h2 className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wide text-ink-300">Próximos</h2>}
            {upcoming.map((j) => <JobCard key={j.assignmentId} job={j} now={now} busy={busy} act={act} arrival={arrivals[j.assignmentId]} />)}
            {current?.canDrop && <p className="-mt-1 mb-2 text-center text-xs text-ink-400">Podés devolver un viaje a la bolsa hasta {jobBoard?.releaseUntilHours ?? 24} h antes.</p>}
            {done.length > 0 && <h2 className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wide text-ink-300">Terminados hoy</h2>}
            {done.map((j) => (
              <div key={j.assignmentId} className="mb-2 flex justify-between rounded-xl border border-ink-800 px-4 py-2 text-sm text-ink-300">
                <span className="font-mono">{j.reference}</span><span>{STAGE_ES[j.tripStage]}</span>
              </div>
            ))}
          </>
        )}

        {tab === "board" && jobBoard && (
          <div className="space-y-2" data-testid="board">
            {workMap}
            <p className="mb-3 text-sm text-ink-200">
              Viajes anticipados para elegir. Máximo {jobBoard.maxPerDay} por día. Los datos del pasajero aparecen al tomarlo.
              Si nadie lo toma, {jobBoard.escalateHours} h antes se ofrece al chofer más cercano.
            </p>
            {!jobBoard.jobs.length && <p className="rounded-2xl border border-ink-800 p-6 text-center text-ink-300">No hay viajes en la bolsa para tu vehículo y horario.</p>}
            {jobBoard.jobs.map((b, i) => {
              const newDay = i === 0 || jobBoard.jobs[i - 1].pickupLocalDate !== b.pickupLocalDate;
              const held = jobBoard.claimsByDay[b.pickupLocalDate] ?? 0;
              const full = held >= jobBoard.maxPerDay;
              return (
                <div key={b.bookingId}>
                  {newDay && (
                    <h2 className="mb-2 mt-4 flex justify-between text-xs font-semibold uppercase tracking-wide text-ink-300">
                      <span className="first-letter:uppercase">{fmtLocalDate(b.pickupLocalDate)}</span>
                      <span className={full ? "text-amber-300" : ""}>tomados {held}/{jobBoard.maxPerDay}</span>
                    </h2>
                  )}
                  <div id={`board-${b.bookingId}`} onClick={() => setPicked(`board-${b.bookingId}`)}
                    className={cx("rounded-2xl border bg-ink-900 p-4 transition", picked === `board-${b.bookingId}` ? "border-cab-500 ring-2 ring-cab-500/60" : "border-ink-800")}>
                    <div className="flex items-baseline justify-between gap-3">
                      <div className="text-2xl font-extrabold tabular-nums">{fmtTime(b.pickupAt)}</div>
                      <div className="text-xl font-extrabold text-cab-400">{money(b.earningsMinor, b.currency)}</div>
                    </div>
                    <div className="mt-1 text-lg font-bold leading-snug">{routeLabel(b)}</div>
                    <div className="mt-2 flex items-center justify-between gap-3">
                      <div className="text-sm text-ink-200">👤 {b.passengers} · 🧳 {b.largeBags} · ~{b.estDurationMin} min{b.flight ? ` · ✈️ ${b.flight}` : ""}</div>
                      <Button className="shrink-0 px-5 py-2.5 text-base font-extrabold" disabled={busy || full} data-testid="claim"
                        onClick={() => act(async () => {
                          const r = await backend.claim(b.bookingId);
                          if (r.outcome === "claimed") { say(true, "¡Viaje tuyo! Lo ves en Viajes."); }
                          else say(false, r.outcome === "already_taken" ? "Otro chofer lo tomó primero." : "Ese viaje ya no está en la bolsa.");
                        })}>{full ? "Límite" : "Tomar"}</Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab === "offers" && (
          <div className="space-y-3">
            {workMap}
            {!offers.length && <p className="rounded-2xl border border-ink-800 p-6 text-center text-ink-300">No hay ofertas abiertas.</p>}
            {offers.map((o) => {
              const left = Math.max(0, Math.round((new Date(o.expiresAt).getTime() - now) / 1000));
              return (
                <div key={o.id} id={`offer-${o.id}`} onClick={() => setPicked(`offer-${o.id}`)}
                  className={cx("rounded-2xl border bg-cab-500/5 p-4 transition", picked === `offer-${o.id}` ? "border-cab-500 ring-2 ring-cab-500/60" : "border-cab-500/40")} data-testid="offer">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="text-2xl font-bold tabular-nums">{fmtTime(o.pickupAt)}</div>
                      <div className="text-xs capitalize text-ink-300">{fmtDateShort(o.pickupAt)}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-2xl font-extrabold text-cab-400">{money(o.earningsMinor, o.currency)}</div>
                      <div className={cx("text-xs tabular-nums", left < 60 ? "text-red-300" : "text-ink-300")}>vence en {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</div>
                    </div>
                  </div>
                  <div className="mt-3 text-lg font-bold">
                    {routeLabel(o)}{o.flight ? <span className="font-semibold text-ink-200"> · ✈️ {o.flight}</span> : ""}
                  </div>
                  <div className="text-sm text-ink-200">👤 {o.passengers} · 🧳 {o.largeBags} · 🎒 {o.carryOn} · ~{o.estDurationMin} min</div>
                  <div className="mt-4 grid grid-cols-2 gap-2 [&_button]:py-4 [&_button]:text-base [&_button]:font-extrabold">
                    <Button variant="outline" disabled={busy || left === 0} onClick={() => act(async () => { await backend.respondOffer(o.id, false); }, "Oferta rechazada.")}>Rechazar</Button>
                    <Button disabled={busy || left === 0} data-testid="accept-offer" onClick={() => act(async () => {
                      const r = await backend.respondOffer(o.id, true);
                      if (r.outcome === "accepted") { say(true, "¡Viaje tuyo! Lo ves en Viajes."); setTab("jobs"); }
                      else say(false, r.outcome === "expired" ? "La oferta venció." : "Otro chofer lo tomó primero.");
                    })}>Aceptar</Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab === "flights" && <FlightsPanel showMine compact />}

        {tab === "radio" && (
          <div className="pt-6">
            <p className="mb-4 text-center text-sm text-ink-300">Canal de despacho. Dejá la app abierta para escuchar.</p>
            <Radio disabled={!me.onShift} />
            {!me.onShift && <p className="mt-3 text-center text-xs text-ink-400">La radio se habilita durante el turno.</p>}
          </div>
        )}

        {/* 📅 Horario (3 Dec): own tab; the team gets a WhatsApp when it changes and dispatch only offers trips in these hours. */}
        {tab === "hours" && (
          <div className="space-y-3" data-testid="my-timetable">
            <h2 className="text-lg font-bold">📅 Mi horario y ausencias</h2>
            <p className="text-sm text-ink-300">Cargá los días y horas en que trabajás, y tus ausencias (vacaciones, médico…). Solo te ofrecemos viajes dentro de tu horario, y la central se entera cuando lo cambiás.</p>
            <TimetableEditor load={loadTimetable} save={saveTimetable} />
          </div>
        )}
        {tab === "earnings" && (
          <div className="grid gap-3">
            {([["Hoy", me.earnings.todayMinor], ["A cobrar (pendiente de liquidar)", me.earnings.accruedMinor], ["Liquidado", me.earnings.settledMinor]] as const).map(([l, v]) => (
              <div key={l} className="flex items-center justify-between rounded-2xl border border-ink-800 px-4 py-4">
                <span className="text-sm text-ink-200">{l}</span>
                <span className="text-xl font-bold tabular-nums">{formatMoney(v, me.earnings.currency, "es-AR")}</span>
              </div>
            ))}
            <div className="flex items-center justify-between rounded-2xl border border-amber-500/30 bg-amber-500/5 px-4 py-4">
              <span className="text-sm text-amber-200">Efectivo cobrado a rendir</span>
              <span className="text-xl font-bold tabular-nums">{formatMoney(me.cashToHandInMinor, me.earnings.currency, "es-AR")}</span>
            </div>
            <p className="text-xs text-ink-400">{me.earnings.trips} viaje(s). La empresa realiza los pagos a choferes.</p>
            <MyPay />
            <details className="rounded-2xl border border-ink-800 px-4 py-3" data-testid="my-details">
              <summary className="cursor-pointer text-sm font-semibold">🏠 Mis datos y contacto de emergencia</summary>
              <div className="mt-3"><DriverPrivateForm load={loadPrivate} save={savePrivate} /></div>
            </details>
            <Button variant="ghost" className="mt-2 w-full text-ink-300" onClick={onSignOut}>Cerrar sesión</Button>
          </div>
        )}
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-20 border-t border-ink-800 bg-ink-950/95 backdrop-blur">
        <div className="mx-auto grid max-w-md grid-cols-7">
          {([["jobs", "🚕", "Viajes", jobs.filter(active).length], ["board", "📋", "Bolsa", jobBoard?.jobs.length ?? 0], ["offers", "🔔", "Ofertas", offers.length], ["flights", "✈️", "Vuelos", 0], ["radio", "📻", "Radio", 0], ["hours", "📅", "Horario", 0], ["earnings", "💰", "Plata", 0]] as const).map(([k, icon, l, n]) => (
            <button key={k} onClick={() => setTab(k)} aria-current={tab === k ? "page" : undefined}
              className={cx("relative flex flex-col items-center gap-0.5 pb-2.5 pt-2 text-[0.72rem] font-bold leading-none", tab === k ? "text-cab-400" : "text-ink-200")}>
              <span className={cx("text-[1.35rem] leading-none", tab === k ? "" : "opacity-80 grayscale-[40%]")} aria-hidden>{icon}</span>{l}
              {tab === k && <span className="absolute inset-x-3 top-0 h-[3px] rounded-b bg-cab-500" />}
              {n > 0 && <span className="absolute right-1 top-1 grid h-5 min-w-5 place-items-center rounded-full bg-cab-500 px-1 text-xs font-extrabold text-ink-950">{n}</span>}
            </button>
          ))}
        </div>
      </nav>

      {toast && <div role="status" className={cx("fixed inset-x-4 bottom-20 z-30 mx-auto max-w-md rounded-xl px-4 py-3 text-sm font-medium shadow-lg", toast.ok ? "bg-emerald-500 text-ink-950" : "bg-red-500 text-white")}>{toast.text}</div>}
    </div>
  );
}

const DOC_ES: Record<string, string> = { license: "Licencia", professional_license: "Licencia profesional", insurance: "Seguro", vtv: "VTV", permit: "Habilitación", other: "Otro" };

/** Statement (pending + past settlements) and document expiry, live mode only. */
function MyPay() {
  const [st, setSt] = useState<DriverStatement | null>(null);
  const [batch, setBatch] = useState<string | null>(null);
  useEffect(() => { backend.driverStatement(batch).then(setSt, () => setSt(null)); }, [batch]);
  if (!st) return null;
  const t = st.totals[0];
  return (
    <div className="grid gap-3" data-testid="my-pay">
      {st.documentProblem && (
        <div className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {st.documentProblem.startsWith("documents_missing") ? "Falta" : "Venció"}: {DOC_ES[st.documentProblem.split(":")[1]] ?? ""}. Sin documentación vigente no podés recibir viajes.
        </div>
      )}
      <div className="rounded-2xl border border-ink-800 px-4 py-3">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-white">{batch ? "Liquidación cerrada" : "Pendiente de liquidar"}</span>
          {batch && <button onClick={() => setBatch(null)} className="text-xs text-cab-400">← Pendiente</button>}
        </div>
        {st.lines.slice(-30).map((l, i) => (
          <div key={i} className="flex justify-between border-t border-ink-800 py-1.5 text-xs">
            <span className="text-ink-200">{fmtDateShort(l.at)} · {l.kind === "trip" ? `Viaje ${l.reference}` : l.kind === "cash" ? `Efectivo ${l.reference}` : `Ajuste: ${l.note}`}</span>
            <span className={cx("tabular-nums", l.cashMinor ? "text-amber-300" : "text-white")}>{l.cashMinor ? `−${formatMoney(l.cashMinor, l.currency, "es-AR")}` : formatMoney(l.earningMinor, l.currency, "es-AR")}</span>
          </div>
        ))}
        {t && <div className="mt-2 flex justify-between border-t border-ink-700 pt-2 text-sm font-semibold">
          <span>{t.netMinor >= 0 ? "Te pagamos" : "A rendir"}</span><span className="tabular-nums">{formatMoney(Math.abs(t.netMinor), t.currency, "es-AR")}</span>
        </div>}
        {!st.lines.length && <p className="py-2 text-xs text-ink-400">Sin movimientos pendientes.</p>}
      </div>
      {st.batches.length > 0 && (
        <div className="rounded-2xl border border-ink-800 px-4 py-3 text-xs">
          <div className="mb-1 font-semibold uppercase tracking-wide text-ink-300">Liquidaciones</div>
          {st.batches.map((b) => (
            <button key={b.id} onClick={() => setBatch(b.id)} className="flex w-full justify-between py-1.5 text-left">
              <span className="text-ink-200">{fmtDateShort(b.at)} · {b.trips} viaje(s)</span><span className="tabular-nums text-white">{formatMoney(b.netMinor, b.currency, "es-AR")}</span>
            </button>
          ))}
        </div>
      )}
      {st.documents.length > 0 && (
        <div className="rounded-2xl border border-ink-800 px-4 py-3 text-xs">
          <div className="mb-1 font-semibold uppercase tracking-wide text-ink-300">Mi documentación</div>
          {st.documents.map((d) => (
            <div key={d.kind} className="flex justify-between py-1">
              <span className="text-ink-200">{DOC_ES[d.kind]}</span>
              <span className={d.status === "ok" ? "text-emerald-300" : d.status === "expiring" ? "text-amber-300" : "text-red-300"}>
                {d.status === "expired" ? "Vencida " : "Vence "}{fmtLocalDate(d.expiresOn, "es-AR")}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const active = (j: DriverJob) => j.tripStage !== "complete" && j.tripStage !== "no_show";

const ARR_ES: Record<string, string> = { landed: "🛬 Aterrizó", immigration: "🛂 Ya pasó migraciones", baggage: "🧳 Retirando equipaje", outside: "🚪 Ya salió" };

function JobCard({ job: j, now, busy, act, arrival, primary = false }: {
  job: DriverJob; now: number; busy: boolean; act: (fn: () => Promise<unknown>, ok?: string) => void; arrival?: DriverArrival; primary?: boolean;
}) {
  const [confirmDrop, setConfirmDrop] = useState(false);
  const [spot, setSpot] = useState("");
  const next = NEXT[j.tripStage];
  const target = j.tripStage === "onboard" ? j.dropoff : j.pickup;
  const q = encodeURIComponent(target.lat != null && target.lng != null ? `${target.lat},${target.lng}` : `${target.label}, Buenos Aires`);
  const mins = Math.round((new Date(j.pickupAt).getTime() - now) / 60000);
  return (
    <div className={cx("mb-3 rounded-2xl border p-4", primary ? "border-cab-500/50 bg-ink-900" : "border-ink-800")} data-testid="job">
      <div className="flex items-start justify-between">
        <div>
          <div className={cx("font-bold tabular-nums", primary ? "text-3xl" : "text-xl")}>{fmtTime(j.pickupAt)}</div>
          <div className="text-xs text-ink-300">{mins > 0 ? `en ${mins >= 120 ? Math.round(mins / 60) + " h" : mins + " min"}` : "ahora"} · <span className="font-mono">{j.reference}</span></div>
        </div>
        <div className="flex flex-col items-end gap-1">
          <Badge tone={j.state === "reserving" ? "held" : "confirmed"}>{j.state === "reserving" ? "Esperando pago" : STAGE_ES[j.tripStage]}</Badge>
          {j.claimSource === "board" && <span className="text-xs text-ink-400">de la bolsa</span>}
        </div>
      </div>
      {arrival?.pin && (
        <a className="mt-3 block rounded-xl border border-emerald-500/50 bg-emerald-500/15 px-3 py-2" data-testid="job-pin" target="_blank" rel="noreferrer"
          href={`https://www.google.com/maps/search/?api=1&query=${arrival.pin.lat},${arrival.pin.lng}`}>
          <div className="font-semibold">📍 El pasajero está en: {arrival.pin.place ?? "ubicación enviada"}</div>
          <div className="text-xs text-ink-200">A las {fmtTime(arrival.pin.at)} · tocá para abrir el mapa</div>
        </a>
      )}
      {arrival?.status && (
        <div className="mt-3 rounded-xl border border-cab-500/50 bg-cab-500/15 px-3 py-2" data-testid="job-arrival">
          <div className="font-semibold">{ARR_ES[arrival.status]}{arrival.status === "outside" && arrival.door ? ` · 🚪 ${arrival.door}` : ""}</div>
          {arrival.updatedAt && <div className="text-xs text-ink-300">Aviso del pasajero a las {fmtTime(arrival.updatedAt)}{arrival.status !== "outside" && arrival.door ? ` · dijo: ${arrival.door}` : ""}</div>}
        </div>
      )}
      <div className="mt-4 space-y-2.5">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-cab-500 text-sm font-extrabold text-ink-950" aria-label="Desde">A</span>
          <div className="min-w-0"><div className="text-xs font-semibold uppercase tracking-wide text-ink-300">Buscar en</div>
            <div className="text-base font-semibold leading-snug text-white">{j.pickup.label}</div></div>
        </div>
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-emerald-500 text-sm font-extrabold text-ink-950" aria-label="Hasta">B</span>
          <div className="min-w-0"><div className="text-xs font-semibold uppercase tracking-wide text-ink-300">Llevar a</div>
            <div className="text-base font-semibold leading-snug text-white">{j.dropoff.label}</div></div>
        </div>
      </div>
      <dl className="mt-3 space-y-1.5 text-sm">
        {j.flight && <div><dt className="inline text-ink-300">Vuelo: </dt><dd className="inline font-mono">{j.flight}</dd></div>}
        {j.direction === "from_airport" && primary && <div className="text-xs text-ink-300">{j.meetingPoint}</div>}
        <div className="flex flex-wrap gap-1.5 pt-1">
          <span className="rounded-lg bg-ink-800 px-2.5 py-1 font-semibold text-white">👤 {j.passengers}</span>
          <span className="rounded-lg bg-ink-800 px-2.5 py-1 font-semibold text-white">🧳 {j.largeBags}</span>
          <span className="rounded-lg bg-ink-800 px-2.5 py-1 font-semibold text-white">🎒 {j.carryOn}</span>
        </div>
        <div><dt className="inline text-ink-300">Pasajero: </dt><dd className="inline">{j.passenger.name}{j.passenger.locale === "en" ? " (EN)" : ""}</dd></div>
        {j.notes && <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-amber-200">{j.notes}</div>}
        <div className={cx("rounded-lg px-3 py-2 font-semibold", j.paymentMode === "prepaid" ? "bg-ink-800 text-ink-200" : "bg-amber-500/15 text-amber-200")}>
          {j.paymentMode === "prepaid" ? "✅ Ya pagó online" : <>💵 Cobrar en efectivo: <span className="text-lg font-extrabold text-white">{j.amountMinor !== null ? formatMoney(j.amountMinor, j.currency!, "es-AR").replace(/,00$/, "") : "—"}</span></>}</div>
      </dl>
      {primary && (
        <div className="mt-4 grid grid-cols-2 gap-2">
          <a href={`https://www.google.com/maps/dir/?api=1&destination=${q}`} target="_blank" rel="noreferrer"><Button variant="outline" className="w-full">🧭 Navegar</Button></a>
          {j.passenger.phone
            ? <a href={`https://wa.me/${j.passenger.phone.replace(/\D/g, "")}`} target="_blank" rel="noreferrer"><Button variant="outline" className="w-full">💬 WhatsApp</Button></a>
            : <span />}
        </div>
      )}
      {primary && j.state === "confirmed" && next && (
        <Button className="mt-3 w-full py-5 text-lg font-extrabold" disabled={busy} data-testid="next-stage"
          onClick={() => act(() => backend.progress(j.assignmentId, next.stage, j.version), next.stage === "complete" ? "Viaje terminado. ¡Gracias!" : next.stage === "en_route" ? "Avisamos al pasajero que vas en camino." : undefined)}>
          {next.label}
        </Button>
      )}
      {primary && j.state === "confirmed" && j.direction === "from_airport" && ["scheduled", "en_route", "at_pickup"].includes(j.tripStage) && (
        <div className="mt-3" data-testid="driver-spot">
          <div className="text-xs text-ink-300">¿Dónde esperás? Le llega al pasajero por WhatsApp.{arrival?.spot ? <> Ahora: <b className="text-white">{arrival.spot}</b></> : null}</div>
          <div className="mt-1 flex gap-2">
            <input value={spot} onChange={(e) => setSpot(e.target.value)} maxLength={80} placeholder="ej. Puerta 5, cartel con tu nombre"
              className="min-w-0 flex-1 rounded-xl border border-ink-600 bg-ink-900 px-3 py-2 text-sm" data-testid="driver-spot-input" />
            <Button variant="outline" disabled={busy || !spot.trim()} className="text-sm"
              onClick={() => act(async () => { await backend.setDriverSpot(j.assignmentId, spot.trim()); setSpot(""); }, "Le avisamos al pasajero dónde esperás.")}>Enviar</Button>
          </div>
        </div>
      )}
      {primary && j.state === "confirmed" && next?.stage === "en_route" && (
        <p className="mt-1.5 text-center text-xs text-ink-300">El pasajero recibe por WhatsApp un link para seguirte en el mapa. Dejá el turno activo para que vea tu ubicación.</p>
      )}
      {j.canDrop && (
        confirmDrop ? (
          <div className="mt-2 grid grid-cols-2 gap-2">
            <Button variant="ghost" onClick={() => setConfirmDrop(false)}>No</Button>
            <Button variant="outline" className="border-red-500/40 text-red-300" disabled={busy}
              onClick={() => act(() => backend.giveBack(j.assignmentId), "Viaje devuelto a la bolsa.")}>Sí, devolver</Button>
          </div>
        ) : (
          <button className="mt-2 w-full text-center text-xs text-ink-300 hover:text-white" onClick={() => setConfirmDrop(true)}>Devolver a la bolsa</button>
        )
      )}
      {primary && j.state === "confirmed" && j.tripStage === "at_pickup" && (
        <Button variant="ghost" className="mt-1 w-full text-red-300" disabled={busy}
          onClick={() => act(() => backend.progress(j.assignmentId, "no_show", j.version), "No-show informado a despacho.")}>El pasajero no se presentó</Button>
      )}
    </div>
  );
}

/** Watches GPS while on shift and sends the latest fix every ~15 s; keeps the screen awake. */
/** Inside the Android app: keep the app's copy of the session current, so it can work with the screen off. */
function useNativeSession() {
  useEffect(() => {
    if (!inNativeApp() || !backend.watchSession) return;
    const send = (s: { url: string; anonKey: string; accessToken: string; expiresAt: number } | null) =>
      postNative(s ? { type: "session", ...s } : { type: "logout" });
    let stop = backend.watchSession(send);
    // The app asks again when its copy is about to expire (re-reading renews it if needed).
    const again = () => { stop(); stop = backend.watchSession!(send); };
    window.addEventListener("stt-native-wants-session", again);
    return () => { stop(); window.removeEventListener("stt-native-wants-session", again); };
  }, []);
}

function useLocationSharing(on: boolean) {
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pos, setPos] = useState<{ lat: number; lng: number; heading: number | null } | null>(null);
  const latest = useRef<GeolocationPosition | null>(null);
  const lastSent = useRef<number>(0);

  // Android app: the app sends the GPS itself (keeps going with the screen off) and tells us how it went.
  useEffect(() => {
    if (!inNativeApp()) return;
    postNative({ type: "shift", on });
    if (!on) { setSentAt(null); setError(null); return; }
    return onNativeLocation((st) => {
      if (st.sentAt !== undefined) setSentAt(st.sentAt ?? null);
      if (st.accuracy !== undefined) setAccuracy(st.accuracy ?? null);
      if (st.error !== undefined) setError(st.error ?? null);
      if (typeof st.lat === "number" && typeof st.lng === "number") setPos({ lat: st.lat, lng: st.lng, heading: st.heading ?? null });
    });
  }, [on]);

  useEffect(() => {
    if (inNativeApp()) return;
    if (!on) { setSentAt(null); setError(null); return; }
    if (!("geolocation" in navigator)) { setError("Este teléfono no tiene GPS disponible."); return; }
    const id = navigator.geolocation.watchPosition(
      (p) => { latest.current = p; setAccuracy(p.coords.accuracy); setError(null); setPos({ lat: p.coords.latitude, lng: p.coords.longitude, heading: p.coords.heading }); },
      (e) => setError(e.code === e.PERMISSION_DENIED ? "Permití la ubicación para aparecer en el mapa." : "Sin señal GPS."),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
    const send = async () => {
      const p = latest.current;
      if (!p || p.timestamp <= lastSent.current) return;
      try {
        await backend.reportLocation({
          lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy,
          heading: p.coords.heading, speed: p.coords.speed, at: new Date(p.timestamp).toISOString(),
        });
        lastSent.current = p.timestamp;
        setSentAt(new Date().toISOString());
      } catch (e) {
        if (e instanceof CommandError && e.code === "off_shift") return;
        setError(navigator.onLine ? "No se pudo enviar la ubicación." : "Sin conexión: la ubicación se enviará al volver la señal.");
      }
    };
    const first = setTimeout(send, 2_000);
    const timer = setInterval(send, SEND_EVERY_MS);

    // Keep the screen on in the dash mount (where supported).
    let lock: { release: () => Promise<void> } | null = null;
    const wl = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    const acquire = () => { if (wl && document.visibilityState === "visible") wl.request("screen").then((l) => { lock = l; }).catch(() => {}); };
    acquire();
    const vis = () => { if (document.visibilityState === "visible") { acquire(); send(); } };
    document.addEventListener("visibilitychange", vis);

    return () => {
      navigator.geolocation.clearWatch(id); clearTimeout(first); clearInterval(timer);
      document.removeEventListener("visibilitychange", vis); lock?.release().catch(() => {});
    };
  }, [on]);

  return { sentAt, accuracy, error, pos };
}


// ------------------------------------------------------------------------------------------ registration
const REG_ERR: Record<string, string> = {
  invalid_invite: "El link venció o ya se usó. Pedile uno nuevo a la central.", email_in_use: "Ya hay una cuenta con ese email.",
  weak_password: "La contraseña tiene que tener 8 caracteres o más.", invalid_email: "Revisá el email.",
  invalid_name: "Escribí nombre y apellido.", invalid_phone: "WhatsApp inválido: con código de país, ej. +54 9 11 1234-5678.",
  phone_in_use: "Ese WhatsApp ya está registrado. Escribile a la central.", invalid_plate: "Patente inválida (ej. AB123CD).",
  invalid_vehicle_class: "Elegí el tipo de vehículo.", vehicle_in_use: "Ese vehículo ya está registrado con otro chofer.",
  too_many: "Hay muchas solicitudes ahora. Probá de nuevo en un rato.",
};
const regErr = (e: unknown) => e instanceof CommandError ? REG_ERR[e.code] ?? (e.message && e.message !== e.code ? e.message : e.code) : (e as Error).message;

/** Invitation link from dispatch: the driver chooses their email and password. */
function InviteClaim({ token, onDone, onCancel }: { token: string; onDone: (s: StaffSession) => void; onCancel: () => void }) {
  const [name, setName] = useState<string | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const [email, setEmail] = useState(""); const [pw, setPw] = useState(""); const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { backend.driverClaim(token).then((r) => setName(r.name), (e) => setBad(regErr(e))); }, [token]);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    if (pw !== pw2) return setErr("Las contraseñas no coinciden.");
    setBusy(true);
    try { await backend.driverClaim(token, { email, password: pw }); onDone(await backend.signIn(email, pw)); }
    catch (x) { setErr(regErr(x)); } finally { setBusy(false); }
  }
  return (
    <div className="mx-auto max-w-sm px-5 py-16" data-testid="invite-claim">
      <div className="flex items-center justify-between"><Logo /><StaffLangSwitch /></div>
      {bad ? <>
        <p className="mt-6 text-ink-200">{bad}</p>
        <Button variant="ghost" className="mt-4" onClick={onCancel}>Ir al inicio</Button>
      </> : !name ? <p className="mt-6 text-ink-300">Cargando…</p> : <>
        <h1 className="mt-6 text-2xl font-semibold">¡Hola {name.split(" ")[0]}!</h1>
        <p className="mt-2 text-sm text-ink-200">Creá tu acceso a la app de choferes. Vas a entrar siempre con este email y contraseña.</p>
        <form onSubmit={submit} className="mt-6 grid gap-4">
          <Field label="Email"><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required /></Field>
          <Field label="Contraseña (8 o más caracteres)"><Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" minLength={8} required /></Field>
          <Field label="Repetí la contraseña"><Input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" minLength={8} required /></Field>
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
          <Button type="submit" disabled={busy}>{busy ? "Creando…" : "Crear mi acceso"}</Button>
        </form>
      </>}
    </div>
  );
}

/** "Quiero ser chofer": the application waits for dispatch to approve it. */
function Signup({ onDone, onCancel }: { onDone: (s: StaffSession) => void; onCancel: () => void }) {
  const [classes, setClasses] = useState<{ code: string; nameEs: string; maxPassengers: number }[]>([]);
  const [f, setF] = useState({ name: "", whatsapp: "+549", email: "", password: "", vehicleClass: "", plate: "", vehicleDesc: "" });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { backend.vehicleClassOptions().then((c) => { setClasses(c); setF((x) => ({ ...x, vehicleClass: x.vehicleClass || c[0]?.code || "" })); }).catch(() => {}); }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await backend.driverSignup(f); onDone(await backend.signIn(f.email.trim().toLowerCase(), f.password)); }
    catch (x) { setErr(regErr(x)); } finally { setBusy(false); }
  }
  return (
    <div className="mx-auto max-w-sm px-5 py-12" data-testid="driver-signup">
      <div className="flex items-center justify-between"><Logo /><StaffLangSwitch /></div>
      <h1 className="mt-6 text-2xl font-semibold">Quiero ser chofer</h1>
      <p className="mt-2 text-sm text-ink-200">Completá tus datos y los de tu vehículo. La central revisa la solicitud y te avisa por WhatsApp.</p>
      <form onSubmit={submit} className="mt-6 grid gap-4">
        <Field label="Nombre y apellido"><Input value={f.name} onChange={set("name")} autoComplete="name" required /></Field>
        <Field label="WhatsApp (con código de país)"><Input type="tel" value={f.whatsapp} onChange={set("whatsapp")} autoComplete="tel" required /></Field>
        <Field label="Tipo de vehículo">
          <select value={f.vehicleClass} onChange={set("vehicleClass")} className="w-full rounded-xl border border-ink-700 bg-ink-900 px-3 py-2.5 text-sm text-white">
            {classes.map((c) => <option key={c.code} value={c.code}>{c.nameEs} · hasta {c.maxPassengers} pasajeros</option>)}
          </select>
        </Field>
        <Field label="Patente"><Input value={f.plate} onChange={set("plate")} placeholder="AB123CD" required /></Field>
        <Field label="Modelo y color"><Input value={f.vehicleDesc} onChange={set("vehicleDesc")} placeholder="Toyota Corolla gris" /></Field>
        <Field label="Email (para entrar a la app)"><Input type="email" value={f.email} onChange={set("email")} autoComplete="username" required /></Field>
        <Field label="Contraseña (8 o más caracteres)"><Input type="password" value={f.password} onChange={set("password")} autoComplete="new-password" minLength={8} required /></Field>
        {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
        <Button type="submit" disabled={busy}>{busy ? "Enviando…" : "Enviar solicitud"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>Ya tengo cuenta</Button>
      </form>
    </div>
  );
}

function Application({ a, onRefresh, onSignOut }: { a: NonNullable<Awaited<ReturnType<typeof backend.driverApplication>>>; onRefresh: () => void; onSignOut: () => void }) {
  const msg = a.status === "pending"
    ? { t: "Tu solicitud está en revisión", d: "La central está revisando tus datos. Te avisamos por WhatsApp apenas te aprueben; después vas a poder activar tu turno y recibir viajes." }
    : a.status === "suspended"
    ? { t: "Tu cuenta está suspendida", d: "Por ahora no podés recibir viajes. Escribile a la central para resolverlo." }
    : { t: "Tu solicitud no fue aprobada", d: "Si creés que es un error, escribile a la central." };
  return (
    <div className="mx-auto max-w-sm px-5 py-16" data-testid="driver-application">
      <div className="flex items-center justify-between"><Logo /><StaffLangSwitch /></div>
      <h1 className="mt-6 text-2xl font-semibold">{msg.t}</h1>
      <p className="mt-2 text-sm text-ink-200">Hola {a.fullName.split(" ")[0]}. {msg.d}</p>
      {a.note && a.status !== "pending" && <p className="mt-3 rounded-xl bg-ink-900 p-3 text-sm text-ink-200">Motivo: {a.note}</p>}
      <div className="mt-6 flex gap-2">
        <Button variant="outline" onClick={onRefresh}>Actualizar</Button>
        <Button variant="ghost" onClick={onSignOut}>Salir</Button>
      </div>
    </div>
  );
}
