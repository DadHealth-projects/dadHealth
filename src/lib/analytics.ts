"use client";

import { permittedProperties } from './analytics/contract';

export type AnalyticsConsentValue = 'granted' | 'denied';
export const ANALYTICS_CONSENT_KEY = 'dadhealth.analytics-consent';
export const ANALYTICS_SETTINGS_EVENT = 'dadhealth:open-cookie-settings';
const scopeKey = 'dadhealth.analytics.scopes.v1';
const revokedKey = 'dadhealth.analytics.revoked.v1';
type Scope = { owner: string | null; consent: string; secret: string; expiresAt?: string };
let owner: string | null = null;
let withdrawn = false, listening = false;
let pageviewCaptured = false;
const requests = new Set<AbortController>();
const pendingRevocations = new Map<string, Scope>();
let revocationRunning = false;
let credentialEpoch = 0;
let credentialBusy = false;
let credentialBlocked = false;
const liveScope = () => !credentialBlocked ? read(scopeKey).find(s => s.owner===owner && Date.parse(s.expiresAt ?? '')>Date.now()) : undefined;
async function prepareCredential(explicit = false) {
  if(!permitted() || credentialBusy) return;
  const acceptedOwner=owner, generation=credentialEpoch;
  const previous=read(scopeKey).find(s=>s.owner===owner);
  if(!explicit && (!previous || Date.parse(previous.expiresAt ?? '')<=Date.now() || !Number.isFinite(Date.parse(previous.expiresAt ?? '')))) { credentialBlocked=true; return; }
  if(!explicit && !credentialBlocked && Date.parse(previous!.expiresAt!)>Date.now()+86400000) return;
  credentialBusy=true;credentialBlocked=true;
  const controller=new AbortController();requests.add(controller);
  const timer=setTimeout(()=>controller.abort(),8000);
  let issued: Scope | undefined;
  try {
    const response=await fetch('/api/analytics/events',{method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify(explicit
      ? {action:'grant',owner:acceptedOwner}
      : {action:'renew',owner:acceptedOwner,consent:previous!.consent,secret:previous!.secret})});
    if(!response.ok) return;
    const next=await response.json() as Scope;
    if(next.owner!==acceptedOwner || typeof next.consent!=='string' || typeof next.secret!=='string' || !(Date.parse(next.expiresAt ?? '')>Date.now())) return;
    issued=next;
    if(controller.signal.aborted || generation!==credentialEpoch || owner!==acceptedOwner || !permitted()) {
      pendingRevocations.set(next.consent,next);
      window.localStorage.setItem(revokedKey,JSON.stringify([...read(revokedKey),next]));
      void revokePending();return;
    }
    if (previous && previous.consent !== next.consent) {
      pendingRevocations.set(previous.consent,previous);
      window.localStorage.setItem(revokedKey,JSON.stringify([...pendingRevocations.values()]));
    }
    window.localStorage.setItem(scopeKey,JSON.stringify([...read(scopeKey).filter(s=>s.owner!==acceptedOwner),next]));
    void revokePending();
    credentialBlocked=false;
  } catch {
    // Keep a newly issued but unpersisted grant revocable even if storage failed.
    if (issued && issued.consent !== previous?.consent) {
      pendingRevocations.set(issued.consent,issued);
      void revokePending();
    }
  }
  finally {clearTimeout(timer);requests.delete(controller);credentialBusy=false;}
}
function read(key: string): Scope[] {
  try { const rows=JSON.parse(window.localStorage.getItem(key) ?? '[]'); return Array.isArray(rows)?rows:[]; } catch { return []; }
}
// Only a real signup response can start this handoff. The server checks
// confirmation and the original anonymous consent before counting anything.
const registrationKey = 'dadhealth.analytics.registration.v1';
let registrationBusy = false;

export function rememberRegistration(user: { id: string; identities?: unknown[] } | null) {
  if (!user?.identities?.length || !permitted() || (owner && owner !== user.id)) return;
  try {
    const scope = read(scopeKey).find(s => s?.owner === null && Date.parse(s.expiresAt ?? '') > Date.now());
    if (!scope) return;
    window.localStorage.setItem(registrationKey, JSON.stringify({ owner: user.id, consent: scope.consent }));
    void confirmRegistration();
  } catch { /* Auth succeeds independently of optional analytics. */ }
}

async function confirmRegistration() {
  if (!owner || !permitted() || registrationBusy) return;
  let saved: string | null;
  try { saved = window.localStorage.getItem(registrationKey); } catch { return; }
  if (!saved) return;
  const controller = new AbortController();
  registrationBusy = true;
  requests.add(controller);
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const pending = JSON.parse(saved);
    const scope = read(scopeKey).find(s => s?.owner === null && s.consent === pending.consent
      && Date.parse(s.expiresAt ?? '') > Date.now());
    if (pending.owner !== owner || !scope) {
      window.localStorage.removeItem(registrationKey);
      return;
    }
    const response = await fetch('/api/analytics/events', {
      method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'registration', owner, consent: scope.consent, secret: scope.secret }),
    });
    if (response.ok && (await response.json()).accepted === true && !controller.signal.aborted
        && window.localStorage.getItem(registrationKey) === saved) window.localStorage.removeItem(registrationKey);
  } catch { /* The next session restore or reconnect reuses the same receipt. */ }
  finally { clearTimeout(timer); requests.delete(controller); registrationBusy = false; }
}

// Never initialise tracking on auth or privacy handoffs, including callbacks
// delivered to the site root. Only ordinary campaign parameters are admissible.
function campaignValueAllowed(value: string) {
  // Permit words and version numbers, never URL syntax, nested escapes or credentials.
  return /^[\p{L}\p{M}\p{N}_ -]+(?:\.\d+)*$/u.test(value)
    && /[\p{L}\p{N}]/u.test(value)
    && !/(?:^|[ _-])(?:code|token|secret|password|passwd|bearer|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|sk[ _-](?:live|test))(?:$|[ _-])/i.test(value)
    && !/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(value)
    && !/(?:[a-z0-9]{32,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/i.test(value);
}

export function analyticsPageAllowed() {
  if (typeof window === 'undefined') return false;
  const { pathname = '/', search = '', hash = '' } = window.location;
  try {
    if (/^\/(auth|privacy-request|admin)(\/|$)/i.test(decodeURIComponent(pathname))) return false;
    if (hash && !/^#[a-z][\w-]*$/i.test(hash)) return false;
    return !search || search.slice(1).split('&').every(pair => {
      const match = /^utm_(?:source|medium|campaign|term|content)=(.+)$/i.exec(pair);
      return !!match && campaignValueAllowed(decodeURIComponent(match[1].replace(/\+/g, ' ')));
    });
  } catch {
    return false; // Malformed percent escapes or invalid UTF-8.
  }
}

function legacyCookies() {
  return document.cookie.split(';').map(part => part.trim()).filter(part => part.startsWith('cookieyes-consent='));
}

export function readAnalyticsConsent(): AnalyticsConsentValue | null {
  try {
    const saved = window.localStorage.getItem(ANALYTICS_CONSENT_KEY);
    if (saved === 'v2:granted') return 'granted';
    if (saved === 'v2:denied') return 'denied';
    if (saved !== 'granted' && saved !== 'denied') return null;
    for (const cookie of legacyCookies()) {
      const fields = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)).toLowerCase().split(',').map(field => field.trim());
      const rejected = fields.includes('analytics:no') || fields.includes('consent:no');
      if (saved === 'granted' ? rejected : !rejected && fields.includes('analytics:yes')) return null;
    }
    return saved;
  } catch {
    return null;
  }
}

export function saveAnalyticsConsent(value: AnalyticsConsentValue) {
  // A new explicit decision supersedes the old cookie, even while it persists.
  window.localStorage.setItem(ANALYTICS_CONSENT_KEY, legacyCookies().length ? `v2:${value}` : value);
}

let googleConsent: AnalyticsConsentValue | undefined;
function gtag(_command: 'consent', _mode: 'default' | 'update', _settings: Record<string, AnalyticsConsentValue>) {
  (window.dataLayer ??= []).push(arguments);
}

export function syncGoogleConsent() {
  const denied = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' } as const;
  if (!googleConsent) {
    gtag('consent', 'default', { ...denied, analytics_storage: 'denied' });
    googleConsent = 'denied';
  }
  const next = !withdrawn && analyticsPageAllowed() && readAnalyticsConsent() === 'granted' ? 'granted' : 'denied';
  if (next !== googleConsent) {
    gtag('consent', 'update', { ...denied, analytics_storage: next });
    googleConsent = next;
  }
  return next === 'granted';
}

function permitted() {
  try { return !withdrawn && analyticsPageAllowed() && readAnalyticsConsent()==='granted'
    && process.env.NEXT_PUBLIC_ANALYTICS_ENABLED==='true'; } catch { return false; }
}
async function revokePending() {
  if (typeof window === 'undefined' || revocationRunning) return;

  for (const scope of read(revokedKey)) {
    if (scope && typeof scope.consent === 'string') {
      pendingRevocations.set(scope.consent, scope);
    }
  }

  revocationRunning = true;

  try {
    for (const scope of [...pendingRevocations.values()].slice(0, 200)) {
      try {
        const response = await fetch('/api/analytics/events', {
          method: 'POST',
          keepalive: true,
          signal: AbortSignal.timeout(8000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'withdraw', owner: scope.owner, consent: scope.consent, secret: scope.secret }),
        });

        if (!response.ok) continue;

        const result = await response.json();
        if (result?.withdrawn !== true) continue;

        // Remove the retired scope as well if an earlier removal failed.
        window.localStorage.setItem(
          scopeKey,
          JSON.stringify(read(scopeKey).filter(
            item => item?.consent !== scope.consent,
          )),
        );

        window.localStorage.setItem(
          revokedKey,
          JSON.stringify(read(revokedKey).filter(
            item => item?.consent !== scope.consent,
          )),
        );

        pendingRevocations.delete(scope.consent);
      } catch {
        // Retain the capability for a later recovery opportunity.
        break;
      }
    }
  } finally {
    revocationRunning = false;
  }
}
export function initAnalytics(confirmedConsent = false) {
  // No SDK automatic capture, page URL/referrer capture, person properties or
  // session recording. Optional manual events use the validated backend only.
  if (confirmedConsent) withdrawn = false;
  if (typeof window === 'undefined') return;
  if (readAnalyticsConsent() === null) {
    // Never resurrect a conflicting grant when the legacy cookie expires.
    try {
      const old = window.localStorage.getItem(ANALYTICS_CONSENT_KEY);
      if (old === 'granted' || old === 'denied') window.localStorage.removeItem(ANALYTICS_CONSENT_KEY);
      if (old === 'granted') withdrawAnalyticsConsent(false);
    } catch { /* Storage unavailable. Capture stays disabled. */ }
  }
  syncGoogleConsent();
  if (!listening) {
    listening = true;
    window.addEventListener('storage', event => {
      if (event.key === ANALYTICS_CONSENT_KEY || event.key === null) {
        if (readAnalyticsConsent() === 'granted') {
          withdrawn = false;
          syncGoogleConsent();
        } else {
          withdrawAnalyticsConsent(false);
          if (window.dataLayer?.some(item => 'event' in item && item.event === 'gtm.js')) window.location.reload();
        }
      } else if (event.key === revokedKey) {
        void revokePending();
      }
    });

    window.addEventListener('online', () => {
      void revokePending();
      void prepareCredential();
      void confirmRegistration();
    });
  }
  void revokePending();
  void confirmRegistration();

  void prepareCredential(confirmedConsent).then(() => {
    if (permitted() && liveScope() && !pageviewCaptured) {
      pageviewCaptured = true;
      trackEvent('$pageview');
    }
  });
}
export function trackEvent(event: string, properties: Record<string,unknown>={}) {
  if(!permitted() || !permittedProperties(event,properties)) return;
  try {
    const scope=liveScope();
    if(!scope) return;
    const controller=new AbortController();requests.add(controller);
    const timer=setTimeout(()=>controller.abort(),8000);
    void fetch('/api/analytics/events',{method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
      body:JSON.stringify({action:'capture',owner:scope.owner,consent:scope.consent,secret:scope.secret,event:{version:1,id:crypto.randomUUID(),event,timestamp:new Date().toISOString(),properties}})
    }).catch(()=>undefined).finally(()=>{clearTimeout(timer);requests.delete(controller);});
  } catch { /* Optional telemetry never interrupts an action. */ }
}
export function identifyAnalyticsUser(userId: string, _properties: Record<string,unknown>={}) {
  // Ignore all person properties, including legacy email arguments.
  if(owner!==userId) requests.forEach(r=>r.abort());
  if(owner!==userId) credentialEpoch++;
  owner=userId;credentialBlocked=false;void prepareCredential();
  void confirmRegistration();
}
export function resetAnalyticsUser() {
  requests.forEach(r=>r.abort());
  if (owner) {
    try {
      const saved = window.localStorage.getItem(registrationKey);
      if (saved && JSON.parse(saved).owner === owner) window.localStorage.removeItem(registrationKey);
    } catch { /* Account changes must not depend on analytics storage. */ }
  }
  owner=null;
  credentialEpoch++;
  credentialBlocked=false;
}
export function withdrawAnalyticsConsent(persist = true) {
  if(typeof window==='undefined') return;
  withdrawn = true;
  syncGoogleConsent();
  try { window.localStorage.removeItem(registrationKey); } catch { /* Fail closed below. */ }
  credentialEpoch++;credentialBlocked=true;
  pageviewCaptured = false;
requests.forEach(request => request.abort());

for (const scope of [...read(revokedKey), ...read(scopeKey)]) {
  if (scope && typeof scope.consent === 'string') {
    pendingRevocations.set(scope.consent, scope);
  }
}

try {
  if (persist) saveAnalyticsConsent('denied');
} catch {
  // In-memory capture remains disabled.
}

try {
  window.localStorage.setItem(
    revokedKey,
    JSON.stringify([...pendingRevocations.values()]),
  );
  window.localStorage.removeItem(scopeKey);
} catch {
  // In-memory capabilities can still be sent for revocation.
}

void revokePending();
  window.dataLayer=window.dataLayer??[];
  window.dataLayer.push({event:'analytics_consent_withdrawn',analytics_storage:'denied',ad_storage:'denied'});
  // Remove cookies from the previous analytics implementation as well.
  for(const cookie of document.cookie.split(';')) {
    const name=cookie.split('=')[0]?.trim();
    if(name && ['_ga','_gid','_gat','_gcl_','_dc_gtm_','AMP_TOKEN','ph_'].some(p=>name.startsWith(p))) {
      for(const domain of ['',window.location.hostname,'.dadhealth.co.uk']) document.cookie=`${name}=; Max-Age=0; path=/; SameSite=Lax${domain?`; domain=${domain}`:''}`;
    }
  }
  void revokePending();
}
declare global { interface Window { dataLayer?: Array<Record<string,unknown> | IArguments>; } }

/** Snapshot consent for a direct authenticated persistence request. No network,
 * no arbitrary account-wide background consent, and no private properties. */

export const analyticsPersistenceFetch: typeof fetch = (input, init) => {
  let options = init;

  try {
    const request = typeof input === 'object' && 'headers' in input
      ? input
      : undefined;

    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );

    const configured = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();

    if (
      configured &&
      url.origin === new URL(configured).origin &&
      url.pathname.startsWith('/rest/v1/') &&
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
    ) {
      const headers = new Headers(request?.headers);

      new Headers(init?.headers).forEach((value, name) => {
        headers.set(name, value);
      });

      if (!headers.has('x-dadhealth-analytics')) {
        let scope: Scope | undefined;

        try {
          if (owner && permitted()) {
            scope = liveScope();
          }
        } catch {
          scope = undefined;
        }

        headers.set(
          'x-dadhealth-analytics',
          scope ? JSON.stringify(scope) : 'none',
        );
      }

      options = { ...init, headers };
    }
  } catch {
    // Optional instrumentation must not prevent the original request.
  }

  return fetch(input, options);
};
