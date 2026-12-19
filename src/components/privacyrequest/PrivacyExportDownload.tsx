"use client";

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import AuthModal from '@/components/AuthModal';

export default function PrivacyExportDownload({ id, format, autoStart, unavailable }: {
  id: string; format: 'pdf' | 'json'; autoStart: boolean; unavailable: boolean;
}) {
  const { user, loading } = useAuth();
  const [signIn, setSignIn] = useState(false);
  const started = useRef(false);
  const base = '/api/account/exports/' + encodeURIComponent(id) + '/download?format=';
  const href = base + format;
  // Old emails land here. If authenticated, automatically start the file.
  // A failed endpoint redirect disables auto-start to avoid a redirect loop.
  useEffect(() => {
    if (!loading && user && autoStart && !started.current) {
      started.current = true;
      window.location.assign(href);
    }
  }, [loading, user, autoStart, href]);
  const primary = 'inline-block rounded-xl bg-primary px-5 py-3 font-heading font-bold text-primary-foreground';
  return <main className="mx-auto max-w-md space-y-5 px-6 py-12">
    <h1 className="font-heading text-3xl font-bold">Your data download</h1>
    {unavailable ? <p role="alert">This download is unavailable. The link may have expired, or you may need to sign in to the account that requested it.</p>
      : loading ? <p role="status">Checking your sign-in…</p>
      : <p>{user && autoStart ? 'Your download should start automatically.' : 'Sign in to the account that requested this export to download your file.'}</p>}
    {!loading && <>
      {user && autoStart && !unavailable ? <div className="flex flex-wrap gap-3">
        <a className={primary} href={base + 'pdf'}>Download PDF</a>
        <a className="inline-block px-5 py-3 underline" href={base + 'json'}>Download JSON</a>
      </div> : null}
      <button className={user && autoStart && !unavailable ? 'underline' : primary}
        onClick={() => setSignIn(true)}>{user ? 'Sign in to the correct account' : 'Sign in to download'}</button>
    </>}
    <AuthModal open={signIn} onClose={() => setSignIn(false)} returnTo={href} existingAccountOnly
      onSuccess={() => { started.current = true; window.location.assign(href); }} />
    <p className="text-sm text-muted-foreground">Your file contains personal information. Keep it safe.</p>
  </main>;
}
